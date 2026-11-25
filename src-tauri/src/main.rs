#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if let Some(code) = yamagara_lib::keychain::run_cli(&args) {
        std::process::exit(code);
    }
    yamagara_lib::run()
}
