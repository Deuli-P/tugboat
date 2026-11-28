use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, State};

pub struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

pub struct PtyState(pub Mutex<HashMap<String, PtySession>>);

impl Default for PtyState {
    fn default() -> Self {
        PtyState(Mutex::new(HashMap::new()))
    }
}

/// Quote POSIX (zsh/bash) d'un token pour l'écrire sur la ligne de commande.
#[cfg_attr(windows, allow(dead_code))]
fn posix_quote(s: &str) -> String {
    if s.is_empty() {
        return String::from("''");
    }
    let needs_quoting = s.chars().any(|c| {
        c.is_whitespace() || "'\"\\$`&|<>*?[](){}#!;~".contains(c)
    });
    if !needs_quoting {
        return s.to_string();
    }
    if !s.contains('\'') {
        return format!("'{}'", s);
    }
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' | '\\' | '$' | '`' => {
                out.push('\\');
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Quote PowerShell : chaîne littérale entre apostrophes, `'` doublé.
/// Aucune expansion ($var, sous-expressions) n'a lieu dans ce type de chaîne.
#[cfg_attr(not(windows), allow(dead_code))]
fn powershell_quote(s: &str) -> String {
    if s.is_empty() {
        return String::from("''");
    }
    let needs_quoting = s.chars().any(|c| {
        c.is_whitespace()
            || "'\"`$&|<>(){}[]@#;,*?%\u{2018}\u{2019}\u{201A}\u{201B}".contains(c)
    });
    if !needs_quoting {
        return s.to_string();
    }
    let escaped = s
        .replace('\'', "''")
        .replace(['\u{2018}', '\u{2019}', '\u{201A}', '\u{201B}'], "''");
    format!("'{}'", escaped)
}

/// Construit la ligne tapée dans le shell interactif pour lancer le bouton.
#[cfg(not(windows))]
fn build_command_line(command: &str, args: &[String]) -> String {
    let mut line = posix_quote(command);
    for arg in args {
        line.push(' ');
        line.push_str(&posix_quote(arg));
    }
    line.push('\n');
    line
}

#[cfg(windows)]
fn build_command_line(command: &str, args: &[String]) -> String {
    let quoted = powershell_quote(command);
    // Une commande entre quotes est une simple chaîne pour PowerShell :
    // l'opérateur d'appel `&` est nécessaire pour l'exécuter.
    let mut line = if quoted.starts_with('\'') {
        format!("& {}", quoted)
    } else {
        quoted
    };
    for arg in args {
        line.push(' ');
        line.push_str(&powershell_quote(arg));
    }
    // ConPTY attend un retour chariot pour valider la ligne.
    line.push('\r');
    line
}

/// Shell interactif lancé dans chaque PTY.
#[cfg(not(windows))]
fn default_shell() -> CommandBuilder {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    let mut cmd = CommandBuilder::new(&shell);
    // Login shell → hérite du PATH et des alias de l'utilisateur.
    cmd.arg("-l");
    cmd
}

#[cfg(windows)]
fn find_in_path(exe: &str) -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(exe))
        .find(|candidate| candidate.is_file())
}

#[cfg(windows)]
fn default_shell() -> CommandBuilder {
    // `TUGBOAT_SHELL` permet de forcer un shell (ex: cmd.exe, bash.exe de Git).
    if let Ok(custom) = std::env::var("TUGBOAT_SHELL") {
        if !custom.trim().is_empty() {
            return CommandBuilder::new(custom);
        }
    }
    // PowerShell 7 si installé, sinon Windows PowerShell 5.1 (toujours présent).
    let exe = find_in_path("pwsh.exe")
        .or_else(|| find_in_path("powershell.exe"))
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "powershell.exe".to_string());
    let mut cmd = CommandBuilder::new(exe);
    cmd.arg("-NoLogo");
    cmd
}

/// `~` / `~/foo` → dossier personnel (HOME sur Unix, USERPROFILE sur Windows).
fn expand_home(dir: &str) -> String {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok();
    match home {
        Some(home) if dir == "~" => home,
        Some(home) if dir.starts_with("~/") || dir.starts_with("~\\") => {
            format!("{}{}", home, &dir[1..])
        }
        _ => dir.to_string(),
    }
}

/// Décode tout ce qui est décodable dans `pending` et n'y laisse que les
/// octets d'une séquence UTF-8 incomplète en fin de tampon (au plus 3).
/// Les octets réellement invalides sont remplacés par `U+FFFD`.
fn drain_utf8(pending: &mut Vec<u8>) -> String {
    let mut out = String::with_capacity(pending.len());
    let mut start = 0;
    while start < pending.len() {
        match std::str::from_utf8(&pending[start..]) {
            Ok(s) => {
                out.push_str(s);
                start = pending.len();
            }
            Err(e) => {
                let valid_end = start + e.valid_up_to();
                // Sûr : `valid_up_to` délimite un préfixe UTF-8 valide.
                out.push_str(std::str::from_utf8(&pending[start..valid_end]).unwrap());
                match e.error_len() {
                    Some(len) => {
                        out.push('\u{FFFD}');
                        start = valid_end + len;
                    }
                    // Séquence tronquée en fin de tampon : on attend la suite.
                    None => {
                        start = valid_end;
                        break;
                    }
                }
            }
        }
    }
    pending.drain(..start);
    out
}

#[tauri::command]
pub fn pty_spawn(
    app: AppHandle,
    state: State<'_, PtyState>,
    id: String,
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;

    let mut cmd = default_shell();

    if let Some(dir) = cwd.filter(|d| !d.trim().is_empty()) {
        cmd.cwd(expand_home(&dir));
    }

    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| e.to_string())?;
    drop(pair.slave);

    let mut writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| e.to_string())?;

    let trimmed_command = command.trim();
    if !trimmed_command.is_empty() {
        let line = build_command_line(trimmed_command, &args);
        let _ = writer.write_all(line.as_bytes());
        let _ = writer.flush();
    }

    let app_clone = app.clone();
    let id_clone = id.clone();
    std::thread::spawn(move || {
        let event_name = format!("pty:data:{}", id_clone);
        let close_event = format!("pty:close:{}", id_clone);
        let mut buf = [0u8; 4096];
        // Octets d'un caractère UTF-8 coupé entre deux lectures, gardés pour
        // la suivante (sinon un accent/emoji à la frontière devient `�`).
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let chunk = drain_utf8(&mut pending);
                    if !chunk.is_empty() {
                        let _ = app_clone.emit(&event_name, chunk);
                    }
                }
                Err(_) => break,
            }
        }
        if !pending.is_empty() {
            let rest = String::from_utf8_lossy(&pending).into_owned();
            let _ = app_clone.emit(&event_name, rest);
        }
        let _ = app_clone.emit(&close_event, ());
    });

    let session = PtySession {
        master: pair.master,
        writer,
        child,
    };

    state.0.lock().unwrap().insert(id, session);
    Ok(())
}

#[tauri::command]
pub fn pty_write(
    state: State<'_, PtyState>,
    id: String,
    data: String,
) -> Result<(), String> {
    let mut guard = state.0.lock().unwrap();
    let session = guard.get_mut(&id).ok_or_else(|| format!("pty {} not found", id))?;
    session
        .writer
        .write_all(data.as_bytes())
        .map_err(|e| e.to_string())?;
    session.writer.flush().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn pty_resize(
    state: State<'_, PtyState>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let guard = state.0.lock().unwrap();
    let session = guard.get(&id).ok_or_else(|| format!("pty {} not found", id))?;
    session
        .master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn pty_kill(state: State<'_, PtyState>, id: String) -> Result<(), String> {
    let mut guard = state.0.lock().unwrap();
    if let Some(mut session) = guard.remove(&id) {
        let _ = session.child.kill();
        let _ = session.child.wait();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn posix_quoting() {
        assert_eq!(posix_quote("ssh"), "ssh");
        assert_eq!(posix_quote("root@10.0.0.5"), "root@10.0.0.5");
        assert_eq!(posix_quote("hello world"), "'hello world'");
        assert_eq!(posix_quote(""), "''");
        assert_eq!(posix_quote("it's"), "\"it's\"");
    }

    #[test]
    fn powershell_quoting() {
        assert_eq!(powershell_quote("ssh"), "ssh");
        assert_eq!(powershell_quote("root@10.0.0.5"), "'root@10.0.0.5'");
        assert_eq!(powershell_quote("-p"), "-p");
        assert_eq!(powershell_quote("C:\\Program Files\\x"), "'C:\\Program Files\\x'");
        assert_eq!(powershell_quote("it's"), "'it''s'");
        assert_eq!(powershell_quote("$env:PATH"), "'$env:PATH'");
    }

    #[test]
    fn utf8_split_across_reads() {
        // "é" = C3 A9, "🚢" = F0 9F 9A A2, coupés entre deux lectures.
        let mut pending = b"caf\xC3".to_vec();
        assert_eq!(drain_utf8(&mut pending), "caf");
        assert_eq!(pending, b"\xC3");
        pending.extend_from_slice(b"\xA9 \xF0\x9F");
        assert_eq!(drain_utf8(&mut pending), "é ");
        assert_eq!(pending, b"\xF0\x9F");
        pending.extend_from_slice(b"\x9A\xA2!");
        assert_eq!(drain_utf8(&mut pending), "🚢!");
        assert!(pending.is_empty());
    }

    #[test]
    fn utf8_invalid_bytes_replaced() {
        let mut pending = b"a\xFFb\xC3".to_vec();
        assert_eq!(drain_utf8(&mut pending), "a\u{FFFD}b");
        assert_eq!(pending, b"\xC3");
    }

    #[test]
    fn home_expansion() {
        std::env::set_var("HOME", "/home/test");
        assert_eq!(expand_home("~"), "/home/test");
        assert_eq!(expand_home("~/code"), "/home/test/code");
        assert_eq!(expand_home("/tmp"), "/tmp");
    }
}
