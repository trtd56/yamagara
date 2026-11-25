// audiocap: マイクとシステム音声(Core Audio Process Tap, macOS 14.2+)を取得し、
// 16kHz mono s16le を stdout にフレーム形式で書き出す。
// frame = [channel:u8 (0=mic,1=system)][length:u32le][pcm s16le...]
// stdin が閉じられる or SIGTERM で後始末して終了。
//
// --watch: 録音はせず、マイク入力中のプロセス一覧が変わるたびに JSON 1行を出力する。
//   {"inputs":[{"pid":123,"bundle":"us.zoom.xos"}]}
import AVFoundation
import CoreAudio
import Foundation

signal(SIGPIPE, SIG_IGN)
let args = Set(CommandLine.arguments.dropFirst())
let useAEC = args.contains("--aec")  // VoiceProcessingはProcess Tapと干渉するため既定OFF
let useSystem = !args.contains("--no-system")
let useMic = !args.contains("--no-mic")

func log(_ s: String) { FileHandle.standardError.write(("[audiocap] " + s + "\n").data(using: .utf8)!) }

let outLock = NSLock()
func emit(_ ch: UInt8, _ p: UnsafePointer<Float>, _ n: Int) {
  var data = [UInt8](repeating: 0, count: 5 + n * 2)
  data[0] = ch
  let len = UInt32(n * 2)
  for i in 0..<4 { data[1 + i] = UInt8((len >> (8 * UInt32(i))) & 0xff) }
  for i in 0..<n {
    let v = Int16(max(-1, min(1, p[i])) * 32767)
    data[5 + i * 2] = UInt8(truncatingIfNeeded: v)
    data[6 + i * 2] = UInt8(truncatingIfNeeded: v >> 8)
  }
  outLock.lock()
  defer { outLock.unlock() }
  var off = 0
  while off < data.count {
    let w = data.withUnsafeBytes { write(1, $0.baseAddress! + off, data.count - off) }
    if w <= 0 { exit(0) }  // 親プロセスが消えた
    off += w
  }
}

let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!

final class Resampler {
  let conv: AVAudioConverter
  let ch: UInt8
  init(from: AVAudioFormat, ch: UInt8) {
    conv = AVAudioConverter(from: from, to: target)!
    conv.downmix = true
    self.ch = ch
  }
  func process(_ buf: AVAudioPCMBuffer) {
    let cap = AVAudioFrameCount(Double(buf.frameLength) * 16000 / buf.format.sampleRate) + 64
    guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: cap) else { return }
    var fed = false
    var err: NSError?
    conv.convert(to: out, error: &err) { _, status in
      if fed { status.pointee = .noDataNow; return nil }
      fed = true
      status.pointee = .haveData
      return buf
    }
    if out.frameLength > 0, let p = out.floatChannelData?[0] { emit(ch, p, Int(out.frameLength)) }
  }
}

// MARK: - System audio (Process Tap)

func prop<T>(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector, _ initial: T, quiet: Bool = false) -> T {
  var addr = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var value = initial
  var size = UInt32(MemoryLayout<T>.size)
  let st = AudioObjectGetPropertyData(obj, &addr, 0, nil, &size, &value)
  if st != noErr && !quiet { log("AudioObjectGetPropertyData(\(sel)) failed: \(st)") }
  return value
}

var tapID = AudioObjectID(kAudioObjectUnknown)
var aggID = AudioObjectID(kAudioObjectUnknown)
var procID: AudioDeviceIOProcID?
var sysRes: Resampler?

func startSystem() throws {
  let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
  desc.uuid = UUID()
  desc.muteBehavior = .unmuted
  desc.isPrivate = true
  var st = AudioHardwareCreateProcessTap(desc, &tapID)
  guard st == noErr else { throw NSError(domain: "tap", code: Int(st), userInfo: [NSLocalizedDescriptionKey: "AudioHardwareCreateProcessTap failed: \(st)（システム音声録音の権限を確認）"]) }

  let outDev: AudioObjectID = prop(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultSystemOutputDevice, AudioObjectID(0))
  let outUID: CFString = prop(outDev, kAudioDevicePropertyDeviceUID, "" as CFString)

  let agg: [String: Any] = [
    kAudioAggregateDeviceNameKey: "yamagara-tap",
    kAudioAggregateDeviceUIDKey: UUID().uuidString,
    kAudioAggregateDeviceMainSubDeviceKey: outUID as String,
    kAudioAggregateDeviceIsPrivateKey: true,
    kAudioAggregateDeviceIsStackedKey: false,
    kAudioAggregateDeviceTapAutoStartKey: true,
    kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outUID as String]],
    kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: desc.uuid.uuidString]],
  ]
  st = AudioHardwareCreateAggregateDevice(agg as CFDictionary, &aggID)
  guard st == noErr else { throw NSError(domain: "tap", code: Int(st), userInfo: [NSLocalizedDescriptionKey: "AudioHardwareCreateAggregateDevice failed: \(st)"]) }

  var asbd: AudioStreamBasicDescription = prop(tapID, kAudioTapPropertyFormat, AudioStreamBasicDescription())
  guard let fmt = AVAudioFormat(streamDescription: &asbd) else { throw NSError(domain: "tap", code: -1, userInfo: [NSLocalizedDescriptionKey: "invalid tap format"]) }
  let res = Resampler(from: fmt, ch: 1)
  sysRes = res
  let queue = DispatchQueue(label: "audiocap.system", qos: .userInitiated)
  st = AudioDeviceCreateIOProcIDWithBlock(&procID, aggID, queue) { _, inData, _, _, _ in
    guard let b = AVAudioPCMBuffer(pcmFormat: fmt, bufferListNoCopy: inData, deallocator: nil) else { return }
    res.process(b)
  }
  guard st == noErr else { throw NSError(domain: "tap", code: Int(st), userInfo: [NSLocalizedDescriptionKey: "AudioDeviceCreateIOProcIDWithBlock failed: \(st)"]) }
  st = AudioDeviceStart(aggID, procID)
  guard st == noErr else { throw NSError(domain: "tap", code: Int(st), userInfo: [NSLocalizedDescriptionKey: "AudioDeviceStart failed: \(st)"]) }
  log("system audio: \(fmt.sampleRate)Hz \(fmt.channelCount)ch")
}

// MARK: - Mic

let engine = AVAudioEngine()

func startMic() throws {
  let input = engine.inputNode
  if useAEC {
    // スピーカー再生の相手音声がマイクに回り込むのを抑える
    try input.setVoiceProcessingEnabled(true)
    if #available(macOS 14.0, *) {
      input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
    }
  }
  let fmt = input.outputFormat(forBus: 0)
  let res = Resampler(from: fmt, ch: 0)
  input.installTap(onBus: 0, bufferSize: 4096, format: fmt) { buf, _ in res.process(buf) }
  try engine.start()
  log("mic: \(fmt.sampleRate)Hz \(fmt.channelCount)ch aec=\(useAEC)")
}

func cleanup() {
  engine.stop()
  if aggID != kAudioObjectUnknown {
    AudioDeviceStop(aggID, procID)
    if let procID { AudioDeviceDestroyIOProcID(aggID, procID) }
    AudioHardwareDestroyAggregateDevice(aggID)
  }
  if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID) }
}

// MARK: - Watch mode

func inputProcesses() -> [(pid: pid_t, bundle: String)] {
  let sys = AudioObjectID(kAudioObjectSystemObject)
  var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyProcessObjectList, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(sys, &addr, 0, nil, &size) == noErr else { return [] }
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(sys, &addr, 0, nil, &size, &ids) == noErr else { return [] }
  return ids.compactMap { id in
    let running: UInt32 = prop(id, kAudioProcessPropertyIsRunningInput, 0, quiet: true)
    guard running != 0 else { return nil }
    let pid: pid_t = prop(id, kAudioProcessPropertyPID, 0, quiet: true)
    let bundle: CFString = prop(id, kAudioProcessPropertyBundleID, "" as CFString, quiet: true)
    return (pid, bundle as String)
  }
}

if args.contains("--watch") {
  var last = ""
  let timer = DispatchSource.makeTimerSource(queue: .main)
  timer.schedule(deadline: .now(), repeating: 1.5)
  timer.setEventHandler {
    let items = inputProcesses().sorted { $0.pid < $1.pid }
      .map { "{\"pid\":\($0.pid),\"bundle\":\"\($0.bundle)\"}" }
    let line = "{\"inputs\":[\(items.joined(separator: ","))]}\n"
    if line != last {
      last = line
      let d = Array(line.utf8)
      if d.withUnsafeBytes({ write(1, $0.baseAddress!, d.count) }) <= 0 { exit(0) }
    }
  }
  timer.resume()
  Thread.detachNewThread {
    while FileHandle.standardInput.availableData.count > 0 {}
    exit(0)
  }
  dispatchMain()
}

do {
  if useSystem { try startSystem() }
  if useMic { try startMic() }
} catch {
  log("error: \(error.localizedDescription)")
  cleanup()
  exit(1)
}
log("ready")

for sig in [SIGTERM, SIGINT] {
  signal(sig, SIG_IGN)
  let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
  src.setEventHandler { cleanup(); exit(0) }
  src.resume()
  _ = Unmanaged.passRetained(src)
}
// stdin が閉じたら（親が終了したら）終了
Thread.detachNewThread {
  while FileHandle.standardInput.availableData.count > 0 {}
  DispatchQueue.main.async { cleanup(); exit(0) }
}
dispatchMain()
