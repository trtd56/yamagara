// FoundationModels（Apple Intelligence のオンデバイスモデル）を OpenAI 互換の /v1/chat/completions で返す評価用サーバー
// 使い方: fmserver [port=11500]  →  LLM_BASE_URL=http://127.0.0.1:11500/v1 pnpm eval など
// response_format: json_schema は DynamicGenerationSchema に変換して制約付き生成、json_object はプロンプトで指示するだけ
import Foundation
import FoundationModels
import Network

func log(_ s: String) { FileHandle.standardError.write((s + "\n").data(using: .utf8)!) }

let port = NWEndpoint.Port(rawValue: UInt16(CommandLine.arguments.dropFirst().first ?? "11500")!)!

// MARK: - JSON Schema → DynamicGenerationSchema

final class SchemaConverter {
    var n = 0
    func name(_ base: String) -> String { n += 1; return "\(base)\(n)" }

    func convert(_ s: [String: Any], _ hint: String = "Root") -> DynamicGenerationSchema {
        if let any = s["anyOf"] as? [[String: Any]] {
            // 文字列enumだけの anyOf はまとめて1つの選択肢にする
            if any.allSatisfy({ ($0["enum"] as? [String]) != nil }) {
                return DynamicGenerationSchema(name: name(hint), anyOf: any.flatMap { $0["enum"] as! [String] })
            }
            return DynamicGenerationSchema(name: name(hint), anyOf: any.map { convert($0, hint) })
        }
        if let e = s["enum"] as? [String] {
            return DynamicGenerationSchema(name: name(hint), anyOf: e)
        }
        switch s["type"] as? String {
        case "object":
            let props = s["properties"] as? [String: Any] ?? [:]
            let required = Set(s["required"] as? [String] ?? [])
            let order = (s["required"] as? [String] ?? []) + props.keys.filter { !required.contains($0) }.sorted()
            return DynamicGenerationSchema(name: name(hint), properties: order.map { key in
                DynamicGenerationSchema.Property(name: key, schema: convert(props[key] as? [String: Any] ?? [:], key.capitalized), isOptional: !required.contains(key))
            })
        case "array":
            return DynamicGenerationSchema(arrayOf: convert(s["items"] as? [String: Any] ?? [:], hint + "Item"),
                                           minimumElements: s["minItems"] as? Int, maximumElements: s["maxItems"] as? Int)
        case "integer": return DynamicGenerationSchema(type: Int.self)
        case "number": return DynamicGenerationSchema(type: Double.self)
        case "boolean": return DynamicGenerationSchema(type: Bool.self)
        default:
            if let p = s["pattern"] as? String, let re = try? Regex(p) {
                return DynamicGenerationSchema(type: String.self, guides: [.pattern(re)])
            }
            return DynamicGenerationSchema(type: String.self)
        }
    }
}

// MARK: - Chat completion

struct Failure: Error { let status: Int; let message: String }

func complete(_ body: [String: Any]) async throws -> [String: Any] {
    guard SystemLanguageModel.default.isAvailable else { throw Failure(status: 503, message: "model unavailable: \(SystemLanguageModel.default.availability)") }
    let messages = body["messages"] as? [[String: Any]] ?? []
    let text = { (m: [String: Any]) -> String in
        if let s = m["content"] as? String { return s }
        return (m["content"] as? [[String: Any]] ?? []).compactMap { $0["text"] as? String }.joined(separator: "\n")
    }
    let system = messages.filter { $0["role"] as? String == "system" }.map(text).joined(separator: "\n\n")
    // 複数ターンは評価では使わないので、system 以外を1つのプロンプトにまとめる
    var prompt = messages.filter { $0["role"] as? String != "system" }.map(text).joined(separator: "\n\n")
    let format = body["response_format"] as? [String: Any]
    var options = GenerationOptions()
    if let t = body["temperature"] as? Double { options.temperature = t }
    if let m = (body["max_tokens"] ?? body["max_completion_tokens"]) as? Int { options.maximumResponseTokens = m }

    let session = LanguageModelSession(instructions: system)
    let t0 = Date()
    var content: String
    do {
        if format?["type"] as? String == "json_schema",
           let js = (format?["json_schema"] as? [String: Any])?["schema"] as? [String: Any] {
            let schema = try GenerationSchema(root: SchemaConverter().convert(js), dependencies: [])
            content = try await session.respond(to: prompt, schema: schema, options: options).content.jsonString
        } else {
            if format?["type"] as? String == "json_object" { prompt += "\n\n出力はJSONオブジェクトのみ。コードフェンスや説明文は付けない。" }
            content = try await session.respond(to: prompt, options: options).content
            content = content.replacingOccurrences(of: #"^\s*```(?:json)?\s*|\s*```\s*$"#, with: "", options: .regularExpression)
        }
    } catch let e as LanguageModelSession.GenerationError {
        throw Failure(status: 400, message: "generation error: \(e)")
    }
    log(String(format: "%.1fs in=%d chars out=%d chars schema=%@", Date().timeIntervalSince(t0), system.count + prompt.count, content.count, format?["type"] as? String ?? "none"))
    return [
        "id": "fm-\(UUID().uuidString)", "object": "chat.completion", "created": Int(Date().timeIntervalSince1970),
        "model": "apple-foundation", "usage": ["prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0],
        "choices": [["index": 0, "finish_reason": "stop", "message": ["role": "assistant", "content": content]]],
    ]
}

// MARK: - Minimal HTTP/1.1 over NWListener

func respond(_ conn: NWConnection, _ status: Int, _ obj: Any) {
    let body = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data()
    let head = "HTTP/1.1 \(status) \(status == 200 ? "OK" : "Error")\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
    conn.send(content: Data(head.utf8) + body, completion: .contentProcessed { _ in conn.cancel() })
}

func receive(_ conn: NWConnection, _ buf: Data = Data()) {
    conn.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { data, _, done, err in
        var buf = buf
        if let data { buf.append(data) }
        guard let sep = buf.range(of: Data("\r\n\r\n".utf8)) else {
            if done || err != nil { conn.cancel() } else { receive(conn, buf) }
            return
        }
        let head = String(decoding: buf[..<sep.lowerBound], as: UTF8.self)
        let len = head.split(separator: "\r\n").first { $0.lowercased().hasPrefix("content-length:") }
            .flatMap { Int($0.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)) } ?? 0
        let body = buf[sep.upperBound...]
        if body.count < len && !done { receive(conn, buf); return }
        let line = head.split(separator: "\r\n").first ?? ""
        if line.hasPrefix("GET") { respond(conn, 200, ["object": "list", "data": [["id": "apple-foundation", "object": "model"]]]); return }
        guard line.contains("/chat/completions"), let json = try? JSONSerialization.jsonObject(with: Data(body)) as? [String: Any] else {
            respond(conn, 404, ["error": ["message": "not found"]]); return
        }
        Task {
            do { respond(conn, 200, try await complete(json)) }
            catch let f as Failure { log("\(f.status) \(f.message)"); respond(conn, f.status, ["error": ["message": f.message]]) }
            catch { log("500 \(error)"); respond(conn, 500, ["error": ["message": "\(error)"]]) }
        }
    }
}

let listener = try NWListener(using: .tcp, on: port)
listener.newConnectionHandler = { conn in conn.start(queue: .global()); receive(conn) }
listener.start(queue: .global())
log("fmserver on http://127.0.0.1:\(port)/v1 available=\(SystemLanguageModel.default.isAvailable)")
dispatchMain()
