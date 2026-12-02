use std::path::{Path, PathBuf};

pub const MAX_WINDOWS_CMDLINE_UTF16: usize = 32_767;
pub const DEFAULT_PROXY_PORT_START: u16 = 60_080;
pub const DEFAULT_PROXY_PORT_END: u16 = 60_089;
pub const DEFAULT_SANDBOX_USERNAME: &str = "claude_srt";
pub const DEFAULT_WFP_SUBLAYER_GUID: &str = "c8d1f2a4-5e7b-4a9c-8d12-3f6a9b0c1e2f";

pub const EXIT_OK: i32 = 0;
pub const EXIT_RUNTIME_ERROR: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_VALIDATION: i32 = 3;
#[cfg_attr(not(windows), allow(dead_code))]
pub const EXIT_UAC_CANCELLED: i32 = 10;
pub const EXIT_INSTALL_CONFLICT: i32 = 13;
pub const EXIT_WFP_ERROR: i32 = 19;

const BLOCKED_SYSTEM_SIDS: &[&str] = &["S-1-5-18", "S-1-5-19", "S-1-5-20"];

const RESERVED_WINDOWS_USERNAMES: &[&str] = &[
    "administrator",
    "guest",
    "system",
    "defaultaccount",
    "wdagutilityaccount",
    "krbtgt",
    "localsystem",
    "localservice",
    "networkservice",
    "trustedinstaller",
    "everyone",
    "anonymous",
];

const DOS_DEVICE_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

/// Validates a Windows domain/local user SID (`^S-1-5-21-\d+-\d+-\d+-\d+$`)
/// and explicitly rejects well-known system SIDs (`S-1-5-18`, `S-1-5-19`, `S-1-5-20`).
pub fn validate_windows_sid(sid: &str) -> Result<(), String> {
    if sid.is_empty() {
        return Err("Windows SID must not be empty".to_string());
    }
    for blocked in BLOCKED_SYSTEM_SIDS {
        if sid.eq_ignore_ascii_case(blocked) {
            return Err(format!(
                "Well-known system SID '{sid}' is not permitted for sandbox operations"
            ));
        }
    }
    let Some(rest) = sid.strip_prefix("S-1-5-21-") else {
        return Err(format!(
            "Invalid Windows SID '{sid}': expected format S-1-5-21-<d>-<d>-<d>-<rid>"
        ));
    };
    let parts: Vec<&str> = rest.split('-').collect();
    if parts.len() != 4 {
        return Err(format!(
            "Invalid Windows SID '{sid}': expected exactly 4 numeric sub-authorities after S-1-5-21"
        ));
    }
    for part in parts {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!(
                "Invalid Windows SID '{sid}': sub-authorities must be unsigned decimal integers"
            ));
        }
        if part.parse::<u32>().is_err() {
            return Err(format!(
                "Invalid Windows SID '{sid}': sub-authority '{part}' overflows u32"
            ));
        }
    }
    Ok(())
}

/// Validates a Windows local sandbox username (`^[A-Za-z0-9._-]{1,20}$`),
/// rejecting reserved Windows account names, Windows DOS device names (`CON`, `NUL`,
/// `COM1`-`COM9`, `LPT1`-`LPT9`, with or without `.ext`), and invalid leading/trailing punctuation.
pub fn validate_sandbox_username(username: &str) -> Result<(), String> {
    if username.is_empty() || username.len() > 20 {
        return Err(format!(
            "Invalid sandbox username '{username}': length must be between 1 and 20 characters"
        ));
    }
    if !username
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return Err(format!(
            "Invalid sandbox username '{username}': allowed characters are A-Z, a-z, 0-9, '.', '_', '-'"
        ));
    }
    if username.starts_with('.') || username.ends_with('.') || username.starts_with('-') {
        return Err(format!(
            "Invalid sandbox username '{username}': cannot start with '.' or '-', or end with '.'"
        ));
    }
    let lower = username.to_ascii_lowercase();
    if RESERVED_WINDOWS_USERNAMES.contains(&lower.as_str()) {
        return Err(format!(
            "Reserved Windows username '{username}' is not permitted as a sandbox account"
        ));
    }
    let stem = lower.split('.').next().unwrap_or("");
    if DOS_DEVICE_NAMES.contains(&stem) {
        return Err(format!(
            "Windows DOS device name '{username}' is not permitted as a sandbox account"
        ));
    }
    Ok(())
}

/// Validates a canonical hyphenated GUID (`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`).
pub fn validate_guid(guid: &str) -> Result<(), String> {
    let bytes = guid.as_bytes();
    if bytes.len() != 36 {
        return Err(format!(
            "Invalid GUID '{guid}': expected 36 characters in 8-4-4-4-12 hex format"
        ));
    }
    for (idx, &b) in bytes.iter().enumerate() {
        let is_dash = matches!(idx, 8 | 13 | 18 | 23);
        if is_dash {
            if b != b'-' {
                return Err(format!("Invalid GUID '{guid}': expected '-' at index {idx}"));
            }
        } else if !b.is_ascii_hexdigit() {
            return Err(format!(
                "Invalid GUID '{guid}': non-hex character at index {idx}"
            ));
        }
    }
    Ok(())
}

/// Validates a proxy port range (`1024 <= start <= end <= 65535`).
pub fn validate_proxy_port_range(start: u16, end: u16) -> Result<(u16, u16), String> {
    if start < 1024 {
        return Err(format!(
            "Invalid proxy port range [{start}, {end}]: start port must be >= 1024"
        ));
    }
    if start > end {
        return Err(format!(
            "Invalid proxy port range [{start}, {end}]: start port must be <= end port"
        ));
    }
    Ok((start, end))
}

/// Validates a single non-privileged loopback proxy port (`1024 <= port <= 65535`).
pub fn validate_proxy_port(port: u16) -> Result<u16, String> {
    validate_proxy_port_range(port, port).map(|(p, _)| p)
}

/// Parses a proxy port range specification like `"60080-60089"` or `"60080:60089"` or `"60080,60089"`.
pub fn parse_proxy_port_range(spec: &str) -> Result<(u16, u16), String> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err("Proxy port range specification must not be empty".to_string());
    }
    let sep = if trimmed.contains('-') {
        Some('-')
    } else if trimmed.contains(':') {
        Some(':')
    } else if trimmed.contains(',') {
        Some(',')
    } else {
        None
    };

    if let Some(delim) = sep {
        let parts: Vec<&str> = trimmed.split(delim).collect();
        if parts.len() != 2 {
            return Err(format!(
                "Invalid proxy port range '{spec}': expected '<start>-<end>'"
            ));
        }
        let start = parts[0]
            .trim()
            .parse::<u16>()
            .map_err(|_| format!("Invalid proxy port start '{}' in '{spec}'", parts[0]))?;
        let end = parts[1]
            .trim()
            .parse::<u16>()
            .map_err(|_| format!("Invalid proxy port end '{}' in '{spec}'", parts[1]))?;
        validate_proxy_port_range(start, end)
    } else {
        let port = trimmed
            .parse::<u16>()
            .map_err(|_| format!("Invalid proxy port '{spec}'"))?;
        validate_proxy_port_range(port, port)
    }
}

/// Quotes a single argument according to Win32 `CommandLineToArgvW` / MSVCRT rules.
/// Aligns whitespace detection with JS `/[\s"]/` (`char::is_whitespace() || '"'`).
pub fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| c.is_whitespace() || c == '"') {
        return arg.to_string();
    }

    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;

    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }

    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

/// Checks if a path or program string contains a colon (`:`) outside a leading
/// Windows drive prefix (`^[A-Za-z]:`), catching NTFS Alternate Data Streams
/// (e.g., `payload.bat::$DATA`, `file.txt:stream`).
pub fn has_colon_outside_drive_prefix(s: &str) -> bool {
    let bytes = s.as_bytes();
    let after_drive = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        &s[2..]
    } else {
        s
    };
    after_drive.contains(':')
}

/// Rejects Windows batch script targets (`.bat` / `.cmd`, case-insensitive,
/// after trimming trailing dots and whitespace per Win32 path normalization),
/// CR/LF/NUL control characters, and NTFS ADS colons outside a drive prefix
/// (e.g., `payload.bat::$DATA`) to prevent BatBadBut implicit `cmd.exe`
/// argument injection via `CreateProcessW`/`CreateProcessAsUserW`.
pub fn reject_batch_script_program(program: &str) -> Result<(), String> {
    if program.contains('\0') || program.contains('\r') || program.contains('\n') {
        return Err("Program path must not contain NUL, CR, or LF characters".to_string());
    }
    if has_colon_outside_drive_prefix(program) {
        return Err(format!(
            "Program path '{program}' contains disallowed colon outside drive prefix (possible NTFS ADS)"
        ));
    }
    let normalized = program.trim_end_matches(|c: char| c == '.' || c == ' ' || c == '\t');
    let lower = normalized.to_ascii_lowercase();
    if lower.ends_with(".bat") || lower.ends_with(".cmd") {
        return Err(format!(
            "Refusing to execute batch script '{program}' directly (.bat/.cmd targets are disallowed)"
        ));
    }
    Ok(())
}

/// Validates an HTTP(S) proxy URL (`http://` or `https://` scheme, non-empty host,
/// no NUL bytes, control characters, or whitespace).
pub fn validate_proxy_url(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > 2048 {
        return Err("Proxy URL must be between 1 and 2048 characters".to_string());
    }
    for ch in raw.chars() {
        if ch == '\0' || ch.is_ascii_control() || ch.is_whitespace() {
            return Err(
                "Proxy URL must not contain NUL, control characters, or whitespace".to_string(),
            );
        }
    }
    let rest = if let Some(r) = raw.strip_prefix("http://") {
        r
    } else if let Some(r) = raw.strip_prefix("https://") {
        r
    } else {
        return Err(format!(
            "Invalid proxy URL '{raw}': scheme must be http:// or https://"
        ));
    };

    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
    let host = if let Some(after_bracket) = host_port.strip_prefix('[') {
        let Some((ipv6_host, after_close)) = after_bracket.split_once(']') else {
            return Err(format!(
                "Invalid proxy URL '{raw}': unclosed IPv6 host bracket"
            ));
        };
        if let Some(port_part) = after_close.strip_prefix(':') {
            let port = port_part
                .parse::<u16>()
                .map_err(|_| format!("Invalid proxy URL '{raw}': invalid port '{port_part}'"))?;
            if port == 0 {
                return Err(format!("Invalid proxy URL '{raw}': port must be > 0"));
            }
        } else if !after_close.is_empty() {
            return Err(format!("Invalid proxy URL '{raw}': malformed authority"));
        }
        ipv6_host
    } else if let Some((h, port_part)) = host_port.rsplit_once(':') {
        let port = port_part
            .parse::<u16>()
            .map_err(|_| format!("Invalid proxy URL '{raw}': invalid port '{port_part}'"))?;
        if port == 0 {
            return Err(format!("Invalid proxy URL '{raw}': port must be > 0"));
        }
        h
    } else {
        host_port
    };

    if host.is_empty() {
        return Err(format!(
            "Invalid proxy URL '{raw}': host must not be empty"
        ));
    }
    Ok(raw.to_string())
}

/// Detects `cmd.exe` invocations using `/s` + `/c` (or `/k`) where `cmd.exe` strips
/// a single outer `"..."` pair verbatim without MSVCRT backslash-escaping.
pub fn is_cmd_exe_slash_s_command(program: &str, args: &[String]) -> bool {
    if args.len() < 3 {
        return false;
    }
    let base = program
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(program)
        .trim_end_matches(|c: char| c == '.' || c == ' ' || c == '\t');
    if !base.eq_ignore_ascii_case("cmd") && !base.eq_ignore_ascii_case("cmd.exe") {
        return false;
    }
    let flags = &args[..args.len() - 1];
    if !flags.iter().all(|f| f.starts_with('/') || f.starts_with('-')) {
        return false;
    }
    let has_slash_s = args[..args.len() - 2]
        .iter()
        .any(|f| f.eq_ignore_ascii_case("/s") || f.eq_ignore_ascii_case("-s"));
    let last_flag = &args[args.len() - 2];
    let has_slash_c_or_k = last_flag.eq_ignore_ascii_case("/c")
        || last_flag.eq_ignore_ascii_case("-c")
        || last_flag.eq_ignore_ascii_case("/k")
        || last_flag.eq_ignore_ascii_case("-k");
    has_slash_s && has_slash_c_or_k
}

/// Builds a Win32 command line from `program` and `args`, enforcing NUL/CR/LF/ADS safety
/// and the `CreateProcessW` 32,767 UTF-16 code-unit limit (including the terminating NUL).
pub fn build_windows_command_line(program: &str, args: &[String]) -> Result<String, String> {
    if program.is_empty() {
        return Err("Program path must not be empty".to_string());
    }
    if program.contains('\0') || program.contains('\r') || program.contains('\n') {
        return Err("Program path must not contain NUL, CR, or LF characters".to_string());
    }
    if has_colon_outside_drive_prefix(program) {
        return Err(format!(
            "Program path '{program}' contains disallowed colon outside drive prefix"
        ));
    }
    for arg in args {
        if arg.contains('\0') || arg.contains('\r') || arg.contains('\n') {
            return Err("Command argument must not contain NUL, CR, or LF characters".to_string());
        }
    }

    let mut cmdline = quote_windows_arg(program);
    if is_cmd_exe_slash_s_command(program, args) {
        for flag in &args[..args.len() - 1] {
            cmdline.push(' ');
            cmdline.push_str(&quote_windows_arg(flag));
        }
        let command = &args[args.len() - 1];
        cmdline.push(' ');
        cmdline.push('"');
        cmdline.push_str(command);
        cmdline.push('"');
    } else {
        for arg in args {
            cmdline.push(' ');
            cmdline.push_str(&quote_windows_arg(arg));
        }
    }

    let utf16_len = cmdline.encode_utf16().count();
    if utf16_len + 1 > MAX_WINDOWS_CMDLINE_UTF16 {
        return Err(format!(
            "Command line length ({utf16_len} UTF-16 code units + terminating NUL) exceeds Windows CreateProcessW limit of {MAX_WINDOWS_CMDLINE_UTF16}"
        ));
    }
    Ok(cmdline)
}

/// Sanitizes a Windows filesystem path for ACL and sandbox operations:
/// - Rejects NUL bytes and ASCII control characters (`0x00..=0x1F`, `0x7F`).
/// - Trims whitespace FIRST before prefix/character checks.
/// - Rejects empty paths, Win32 device/extended prefixes (`\\?\`, `\\.\`, `\??\`),
///   UNC prefixes (`\\`, `//`), leading `/` (could be parsed as an `icacls` switch),
///   leading `\` (drive-relative root like `\Windows\System32`), relative paths,
///   drive-relative paths (`C:foo`), wildcard characters (`*`, `?`), `..` path
///   traversal segments, and NTFS ADS colons.
/// - Requires a canonical Windows absolute drive-rooted path (`^[A-Za-z]:\\` or `^[A-Za-z]:/`).
pub fn sanitize_path(raw: &str) -> Result<String, String> {
    for ch in raw.chars() {
        if ch == '\0' {
            return Err("Path must not contain NUL bytes".to_string());
        }
        if ch.is_ascii_control() {
            return Err(format!(
                "Path contains disallowed control character U+{:04X}",
                ch as u32
            ));
        }
    }

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Path must not be empty".to_string());
    }

    let normalized = trimmed.replace('/', "\\");
    if normalized.starts_with(r"\\?\")
        || normalized.starts_with(r"\\.\")
        || normalized.starts_with(r"\??\")
    {
        return Err(format!(
            "Path '{trimmed}' uses a disallowed Windows device/extended namespace prefix"
        ));
    }

    if trimmed.starts_with(r"\\") || trimmed.starts_with("//") || normalized.starts_with(r"\\") {
        return Err(format!(
            "Path '{trimmed}' uses a disallowed UNC network prefix"
        ));
    }

    if trimmed.starts_with('/') {
        return Err(format!(
            "Path '{trimmed}' must not start with '/' (disallowed icacls switch prefix)"
        ));
    }

    if trimmed.starts_with('\\') {
        return Err(format!(
            "Path '{trimmed}' must not start with '\\' (drive-relative root is disallowed)"
        ));
    }

    // Require canonical Windows absolute drive-rooted path (`^[A-Za-z]:[\\/]`)
    let bytes = trimmed.as_bytes();
    if bytes.len() < 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || (bytes[2] != b'\\' && bytes[2] != b'/')
    {
        return Err(format!(
            "Path '{trimmed}' must be an absolute Windows drive-rooted path (e.g. C:\\...)"
        ));
    }

    if trimmed.contains('*') || trimmed.contains('?') {
        return Err(format!(
            "Path '{trimmed}' contains disallowed wildcard character"
        ));
    }

    if normalized.split('\\').any(|seg| seg == "..") {
        return Err(format!(
            "Path '{trimmed}' contains disallowed '..' traversal segment"
        ));
    }

    if has_colon_outside_drive_prefix(trimmed) {
        return Err(format!(
            "Path '{trimmed}' contains disallowed colon outside drive prefix"
        ));
    }

    Ok(trimmed.to_string())
}

/// Strips Windows `\\?\` verbatim prefix from a canonicalized path string, while
/// explicitly rejecting `\\?\UNC\...` network paths instead of stripping them into `UNC\...`.
pub fn strip_verbatim_prefix_checked(canon_str: &str) -> Result<PathBuf, String> {
    if canon_str.len() >= 8 && canon_str[..8].eq_ignore_ascii_case(r"\\?\UNC\") {
        return Err(format!(
            "Canonicalized path '{canon_str}' resolves to a disallowed UNC network share"
        ));
    }
    if let Some(stripped) = canon_str.strip_prefix(r"\\?\") {
        Ok(PathBuf::from(stripped))
    } else {
        Ok(PathBuf::from(canon_str))
    }
}

/// Walks `path` and every existing ancestor component using `symlink_metadata`,
/// rejecting symlinks (and on Windows, all NTFS reparse points including junctions
/// and volume mount points).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn reject_symlinks_and_reparse_points(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    use std::os::windows::fs::MetadataExt;
    #[cfg(windows)]
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

    for ancestor in path.ancestors() {
        if ancestor.as_os_str().is_empty() {
            continue;
        }
        match std::fs::symlink_metadata(ancestor) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "Refusing path '{}': component '{}' is a symbolic link",
                        path.display(),
                        ancestor.display()
                    ));
                }
                #[cfg(windows)]
                if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                    return Err(format!(
                        "Refusing path '{}': component '{}' is a Windows reparse point / junction",
                        path.display(),
                        ancestor.display()
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // Non-existent leaf/intermediate component; continue checking existing parents.
            }
            Err(_) if ancestor.parent().is_none() => {
                // Unreadable drive/filesystem root metadata (e.g. C:\ on restricted configs); continue.
            }
            Err(e) => {
                return Err(format!(
                    "Refusing path '{}': cannot inspect metadata of component '{}' ({e})",
                    path.display(),
                    ancestor.display()
                ));
            }
        }
    }
    Ok(())
}

/// Canonicalizes an existing path on disk when possible, rejecting `\\?\UNC\`
/// network shares and stripping the Windows `\\?\` verbatim prefix returned by
/// `std::fs::canonicalize` on Windows hosts.
pub fn canonicalize_path_best_effort(raw: &str) -> Result<PathBuf, String> {
    let sanitized = sanitize_path(raw)?;
    let path = Path::new(&sanitized);
    if path.exists() {
        match std::fs::canonicalize(path) {
            Ok(canon) => {
                let s = canon.to_string_lossy();
                strip_verbatim_prefix_checked(&s)
            }
            Err(_) => Ok(path.to_path_buf()),
        }
    } else {
        Ok(path.to_path_buf())
    }
}

/// Validates a host:port target string for WFP egress verification.
pub fn validate_probe_target(target: &str) -> Result<(), String> {
    if target.is_empty() || target.len() > 255 {
        return Err("Probe target must be between 1 and 255 characters".to_string());
    }
    if target.chars().any(|c| c.is_ascii_control() || c.is_whitespace()) {
        return Err("Probe target must not contain whitespace or control characters".to_string());
    }
    let Some((host, port_str)) = target.rsplit_once(':') else {
        return Err(format!(
            "Invalid probe target '{target}': expected '<host>:<port>'"
        ));
    };
    if host.is_empty() {
        return Err(format!("Invalid probe target '{target}': empty host"));
    }
    let port: u16 = port_str
        .parse()
        .map_err(|_| format!("Invalid probe target '{target}': invalid port '{port_str}'"))?;
    if port == 0 {
        return Err(format!("Invalid probe target '{target}': port must be > 0"));
    }
    Ok(())
}

pub const MAX_X509_CERT_BYTES: usize = 65_536;

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut filtered = Vec::with_capacity(input.len());
    for b in input.bytes() {
        if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
            continue;
        }
        filtered.push(b);
    }
    if filtered.is_empty() || filtered.len() % 4 != 0 {
        return Err("Invalid base64 certificate length".to_string());
    }
    let val_of = |b: u8| -> Result<u8, String> {
        match b {
            b'A'..=b'Z' => Ok(b - b'A'),
            b'a'..=b'z' => Ok(b - b'a' + 26),
            b'0'..=b'9' => Ok(b - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err(format!("Invalid base64 character 0x{b:02x}")),
        }
    };
    let mut out = Vec::with_capacity((filtered.len() / 4) * 3);
    for (chunk_idx, chunk) in filtered.chunks_exact(4).enumerate() {
        let is_last = (chunk_idx + 1) * 4 == filtered.len();
        let pad = if chunk[3] == b'=' {
            if !is_last {
                return Err("Unexpected '=' padding before end of base64 block".to_string());
            }
            if chunk[2] == b'=' {
                2
            } else {
                1
            }
        } else if chunk[2] == b'=' {
            return Err("Invalid base64 '=' padding".to_string());
        } else {
            0
        };
        let a = val_of(chunk[0])?;
        let b = val_of(chunk[1])?;
        let c = if pad >= 2 { 0 } else { val_of(chunk[2])? };
        let d = if pad >= 1 { 0 } else { val_of(chunk[3])? };
        out.push((a << 2) | (b >> 4));
        if pad < 2 {
            out.push((b << 4) | (c >> 2));
        }
        if pad < 1 {
            out.push((c << 6) | d);
        }
    }
    Ok(out)
}

fn encode_base64_pem_cert(der: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut b64 = String::with_capacity(der.len().div_ceil(3) * 4);
    for chunk in der.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };
        b64.push(TABLE[(b0 >> 2) as usize] as char);
        b64.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            b64.push(TABLE[(((b1 & 0x0F) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            b64.push('=');
        }
        if chunk.len() > 2 {
            b64.push(TABLE[(b2 & 0x3F) as usize] as char);
        } else {
            b64.push('=');
        }
    }
    let mut pem = String::from("-----BEGIN CERTIFICATE-----\n");
    let bytes = b64.as_bytes();
    for line in bytes.chunks(64) {
        if let Ok(s) = std::str::from_utf8(line) {
            pem.push_str(s);
            pem.push('\n');
        }
    }
    pem.push_str("-----END CERTIFICATE-----\n");
    pem
}

fn read_der_tlv(buf: &[u8], offset: usize) -> Result<(u8, usize, usize, usize), String> {
    if offset + 2 > buf.len() {
        return Err("Truncated ASN.1 DER element".to_string());
    }
    let tag = buf[offset];
    let len_byte = buf[offset + 1];
    let (header_len, content_len) = if (len_byte & 0x80) == 0 {
        (2usize, len_byte as usize)
    } else {
        let count = (len_byte & 0x7F) as usize;
        if count == 0 || count > 4 || offset + 2 + count > buf.len() {
            return Err("Invalid ASN.1 DER length encoding".to_string());
        }
        let mut len = 0usize;
        for &b in &buf[offset + 2..offset + 2 + count] {
            len = (len << 8) | (b as usize);
        }
        (2 + count, len)
    };
    let next = offset
        .checked_add(header_len)
        .and_then(|v| v.checked_add(content_len))
        .ok_or_else(|| "ASN.1 DER length overflow".to_string())?;
    if next > buf.len() {
        return Err("ASN.1 DER element exceeds certificate length".to_string());
    }
    Ok((tag, offset + header_len, content_len, next))
}

fn validate_x509_der_structure(der: &[u8]) -> Result<(), String> {
    let (outer_tag, outer_body, outer_len, outer_end) = read_der_tlv(der, 0)?;
    if outer_tag != 0x30 || outer_len == 0 || outer_end != der.len() {
        return Err("Invalid X.509 DER outer Certificate SEQUENCE".to_string());
    }
    let inner = &der[outer_body..outer_end];
    let (tbs_tag, _, tbs_len, sig_alg_off) = read_der_tlv(inner, 0)?;
    if tbs_tag != 0x30 || tbs_len == 0 {
        return Err("Invalid X.509 DER TBSCertificate SEQUENCE".to_string());
    }
    let (alg_tag, _, alg_len, sig_val_off) = read_der_tlv(inner, sig_alg_off)?;
    if alg_tag != 0x30 || alg_len == 0 {
        return Err("Invalid X.509 DER signatureAlgorithm SEQUENCE".to_string());
    }
    let (sig_tag, sig_body, sig_len, end_off) = read_der_tlv(inner, sig_val_off)?;
    if sig_tag != 0x03 || sig_len < 2 || end_off != inner.len() || inner[sig_body] > 7 {
        return Err("Invalid X.509 DER signatureValue BIT STRING".to_string());
    }
    Ok(())
}

/// Computes FIPS 180-4 SHA-1 uppercase hex digest matching `X509Certificate.fingerprint`
/// and PowerShell `Cert:\CurrentUser\Root` thumbprints.
fn sha1_uppercase_hex(data: &[u8]) -> String {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64) * 8;
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([chunk[j], chunk[j + 1], chunk[j + 2], chunk[j + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDCu32),
                _ => (b ^ c ^ d, 0xCA62_C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    format!("{h0:08X}{h1:08X}{h2:08X}{h3:08X}{h4:08X}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedX509Certificate {
    pub sha1_thumb_upper: String,
    pub canonical_pem: String,
    pub der: Vec<u8>,
}

pub fn parse_and_fingerprint_x509_cert(raw_bytes: &[u8]) -> Result<ParsedX509Certificate, String> {
    if raw_bytes.is_empty() {
        return Err("Certificate file is empty".to_string());
    }
    if raw_bytes.len() > MAX_X509_CERT_BYTES {
        return Err(format!(
            "Certificate file exceeds maximum size of {MAX_X509_CERT_BYTES} bytes"
        ));
    }
    let der = if let Ok(text) = std::str::from_utf8(raw_bytes) {
        const BEGIN: &str = "-----BEGIN CERTIFICATE-----";
        const END: &str = "-----END CERTIFICATE-----";
        if let Some(start_idx) = text.find(BEGIN) {
            let after_begin = &text[start_idx + BEGIN.len()..];
            let Some(end_rel) = after_begin.find(END) else {
                return Err("PEM certificate is missing '-----END CERTIFICATE-----'".to_string());
            };
            decode_base64(&after_begin[..end_rel])?
        } else if raw_bytes.first() == Some(&0x30) {
            raw_bytes.to_vec()
        } else {
            return Err("File is not a valid PEM or DER X.509 certificate".to_string());
        }
    } else if raw_bytes.first() == Some(&0x30) {
        raw_bytes.to_vec()
    } else {
        return Err("File is not a valid PEM or DER X.509 certificate".to_string());
    };

    validate_x509_der_structure(&der)?;
    let sha1_thumb_upper = sha1_uppercase_hex(&der);
    let canonical_pem = encode_base64_pem_cert(&der);
    Ok(ParsedX509Certificate {
        sha1_thumb_upper,
        canonical_pem,
        der,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_domain_and_local_user_sids() {
        assert!(validate_windows_sid("S-1-5-21-3623811015-3361044348-30300820-1001").is_ok());
        assert!(validate_windows_sid("S-1-5-21-0-0-0-500").is_ok());
        assert!(validate_windows_sid("S-1-5-21-4294967295-1-2-1000").is_ok());
    }

    #[test]
    fn rejects_system_and_malformed_sids() {
        assert!(validate_windows_sid("S-1-5-18").is_err());
        assert!(validate_windows_sid("S-1-5-19").is_err());
        assert!(validate_windows_sid("S-1-5-20").is_err());
        assert!(validate_windows_sid("s-1-5-18").is_err());
        assert!(validate_windows_sid("").is_err());
        assert!(validate_windows_sid("S-1-5-21-1-2-3").is_err());
        assert!(validate_windows_sid("S-1-5-21-1-2-3-4-5").is_err());
        assert!(validate_windows_sid("S-1-5-21-1-2-abc-1001").is_err());
        assert!(validate_windows_sid("S-1-5-21-1-2-3-4294967296").is_err());
        assert!(validate_windows_sid("S-1-1-0").is_err());
    }

    #[test]
    fn validates_sandbox_usernames() {
        assert!(validate_sandbox_username("claude_srt").is_ok());
        assert!(validate_sandbox_username("srt-user.01").is_ok());
        assert!(validate_sandbox_username("a").is_ok());
        assert!(validate_sandbox_username("12345678901234567890").is_ok());
    }

    #[test]
    fn rejects_reserved_and_invalid_usernames() {
        assert!(validate_sandbox_username("").is_err());
        assert!(validate_sandbox_username("123456789012345678901").is_err());
        assert!(validate_sandbox_username("Administrator").is_err());
        assert!(validate_sandbox_username("guest").is_err());
        assert!(validate_sandbox_username("SYSTEM").is_err());
        assert!(validate_sandbox_username("LocalService").is_err());
        assert!(validate_sandbox_username("bad user").is_err());
        assert!(validate_sandbox_username("bad;user").is_err());
        assert!(validate_sandbox_username("-leadingdash").is_err());
        assert!(validate_sandbox_username("trailingdot.").is_err());
        // P1-12: leading dot & Windows DOS device names (with or without .ext)
        assert!(validate_sandbox_username(".foo").is_err());
        assert!(validate_sandbox_username("...").is_err());
        assert!(validate_sandbox_username("CON").is_err());
        assert!(validate_sandbox_username("prn").is_err());
        assert!(validate_sandbox_username("Aux").is_err());
        assert!(validate_sandbox_username("NUL").is_err());
        assert!(validate_sandbox_username("NUL.txt").is_err());
        assert!(validate_sandbox_username("COM1").is_err());
        assert!(validate_sandbox_username("com9.ext").is_err());
        assert!(validate_sandbox_username("LPT1").is_err());
        assert!(validate_sandbox_username("lpt9.log").is_err());
        assert!(validate_sandbox_username("console").is_ok());
    }

    #[test]
    fn validates_guids() {
        assert!(validate_guid(DEFAULT_WFP_SUBLAYER_GUID).is_ok());
        assert!(validate_guid("01234567-89AB-CDEF-0123-456789abcdef").is_ok());
        assert!(validate_guid("01234567-89ab-cdef-0123-456789abcde").is_err());
        assert!(validate_guid("01234567-89ab-cdef-0123-456789abcdef0").is_err());
        assert!(validate_guid("01234567_89ab-cdef-0123-456789abcdef").is_err());
        assert!(validate_guid("zzzzzzzz-89ab-cdef-0123-456789abcdef").is_err());
        assert!(validate_guid("{01234567-89ab-cdef-0123-456789abcdef}").is_err());
    }

    #[test]
    fn validates_proxy_port_ranges() {
        assert_eq!(validate_proxy_port_range(60080, 60089), Ok((60080, 60089)));
        assert_eq!(validate_proxy_port_range(1024, 65535), Ok((1024, 65535)));
        assert_eq!(parse_proxy_port_range("60080-60089"), Ok((60080, 60089)));
        assert_eq!(parse_proxy_port_range("60080"), Ok((60080, 60080)));
        assert!(validate_proxy_port_range(80, 1024).is_err());
        assert!(validate_proxy_port_range(1023, 60089).is_err());
        assert!(validate_proxy_port_range(60090, 60080).is_err());
        assert!(parse_proxy_port_range("60080-99999").is_err());
        assert!(parse_proxy_port_range("abc-def").is_err());
    }

    #[test]
    fn quotes_and_guards_windows_command_line() {
        assert_eq!(quote_windows_arg("simple"), "simple");
        assert_eq!(quote_windows_arg(""), "\"\"");
        assert_eq!(quote_windows_arg("hello world"), "\"hello world\"");
        assert_eq!(
            quote_windows_arg(r#"a\"b"#),
            r#""a\\\"b""#
        );
        assert_eq!(
            quote_windows_arg(r#"C:\Program Files\"#),
            r#""C:\Program Files\\""#
        );

        let ok_cmd = build_windows_command_line("cmd.exe", &["/c".to_string(), "echo hi".to_string()]);
        assert_eq!(ok_cmd.unwrap(), r#"cmd.exe /c "echo hi""#);

        // P1-1: 32,767 UTF-16 limit includes terminating NUL, so max content is 32,766
        let max_valid_arg = "a".repeat(MAX_WINDOWS_CMDLINE_UTF16 - 5); // "cmd " (4) + 32762 = 32766 (+ NUL = 32767)
        assert!(build_windows_command_line("cmd", &[max_valid_arg]).is_ok());

        let off_by_one_arg = "a".repeat(MAX_WINDOWS_CMDLINE_UTF16 - 4); // "cmd " (4) + 32763 = 32767 (+ NUL = 32768)
        assert!(build_windows_command_line("cmd", &[off_by_one_arg]).is_err());

        let too_long_arg = "a".repeat(MAX_WINDOWS_CMDLINE_UTF16);
        assert!(build_windows_command_line("cmd", &[too_long_arg]).is_err());

        assert!(build_windows_command_line("cmd\0.exe", &[]).is_err());
        assert!(build_windows_command_line("cmd", &["bad\0arg".to_string()]).is_err());
        // R3-P1-4: CR/LF and ADS colon rejection + whitespace quoting alignment
        assert!(build_windows_command_line("cmd\r.exe", &[]).is_err());
        assert!(build_windows_command_line("cmd\n.exe", &[]).is_err());
        assert!(build_windows_command_line("cmd.exe", &["bad\narg".to_string()]).is_err());
        assert!(build_windows_command_line("cmd.exe", &["bad\rarg".to_string()]).is_err());
        assert!(build_windows_command_line(r"C:\temp\run.exe::$DATA", &[]).is_err());
        assert_eq!(quote_windows_arg("line1\nline2"), "\"line1\nline2\"");
        assert_eq!(quote_windows_arg("a\u{00A0}b"), "\"a\u{00A0}b\"");
    }

    #[test]
    fn sanitizes_paths_against_bypass_vectors() {
        assert_eq!(
            sanitize_path(r"  C:\Users\alice\project  ").unwrap(),
            r"C:\Users\alice\project"
        );
        assert!(sanitize_path("C:/Users/alice/project/file..txt").is_ok());
        // R3-P0-3: reject relative, drive-relative, and leading-backslash paths
        assert!(sanitize_path("relative\\sub\\file.txt").is_err());
        assert!(sanitize_path("C:foo\\bar").is_err());
        assert!(sanitize_path("C:").is_err());
        assert!(sanitize_path(r"\Windows\System32").is_err());
        assert!(sanitize_path("").is_err());
        assert!(sanitize_path("   ").is_err());
        assert!(sanitize_path("C:\\bad\0path").is_err());
        assert!(sanitize_path("C:\\bad\npath").is_err());
        assert!(sanitize_path("C:\\bad\x7fpath").is_err());
        assert!(sanitize_path(r"\\?\C:\Windows\System32").is_err());
        assert!(sanitize_path(r"\\.\PhysicalDrive0").is_err());
        // P0-6: leading whitespace before device prefix
        assert!(sanitize_path(r" \\.\PhysicalDrive0").is_err());
        assert!(sanitize_path(r"  \\?\C:\Windows").is_err());
        assert!(sanitize_path(r"\??\C:\Windows").is_err());
        assert!(sanitize_path("//?/C:/Windows").is_err());
        // P0-6: UNC paths, leading '/', wildcards, '..' traversal
        assert!(sanitize_path(r"\\evil\share\file").is_err());
        assert!(sanitize_path(" //evil/share/file").is_err());
        assert!(sanitize_path("/reset").is_err());
        assert!(sanitize_path(" /grant").is_err());
        assert!(sanitize_path("/tmp/project/file.txt").is_err());
        assert!(sanitize_path(r"C:\Users\alice\*.txt").is_err());
        assert!(sanitize_path(r"C:\Users\alice\a?.txt").is_err());
        assert!(sanitize_path(r"C:\Users\alice\..\bob").is_err());
        assert!(sanitize_path("C:/Users/alice/../bob").is_err());
        assert!(sanitize_path("..").is_err());
        assert!(sanitize_path(r"C:\Users\alice\secret.txt:ads").is_err());
        // R3-P0-3: \\?\UNC\ must be rejected instead of stripped to UNC\
        assert!(strip_verbatim_prefix_checked(r"\\?\UNC\evil\share\file").is_err());
        assert!(strip_verbatim_prefix_checked(r"\\?\unc\evil\share\file").is_err());
        assert_eq!(
            strip_verbatim_prefix_checked(r"\\?\C:\Users\alice").unwrap(),
            PathBuf::from(r"C:\Users\alice")
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_on_target_and_ancestors() {
        // Canonicalize temp_dir first (on macOS, /var -> /private/var is itself a symlink).
        let canonical_tmp = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let base = canonical_tmp.join(format!("srt-win-symlink-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let real_dir = base.join("real");
        std::fs::create_dir_all(&real_dir).unwrap();
        let link_dir = base.join("link");
        std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();

        assert!(reject_symlinks_and_reparse_points(&real_dir).is_ok());
        assert!(reject_symlinks_and_reparse_points(&link_dir).is_err());
        assert!(reject_symlinks_and_reparse_points(&link_dir.join("child")).is_err());

        // E5-P2-2: Non-NotFound metadata error (PermissionDenied) on a non-root ancestor must fail closed
        let locked_dir = base.join("locked");
        std::fs::create_dir_all(&locked_dir).unwrap();
        let locked_child = locked_dir.join("secret");
        std::fs::write(&locked_child, b"x").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o000)).unwrap();
        // Verify symlink_metadata actually returns PermissionDenied (skipped only if running as root)
        if let Err(e) = std::fs::symlink_metadata(&locked_child) {
            if e.kind() == std::io::ErrorKind::PermissionDenied {
                assert!(reject_symlinks_and_reparse_points(&locked_child).is_err());
            }
        }
        let _ = std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o755));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn validates_proxy_urls() {
        assert_eq!(
            validate_proxy_url("http://127.0.0.1:60080").unwrap(),
            "http://127.0.0.1:60080"
        );
        assert_eq!(
            validate_proxy_url("https://[::1]:60081").unwrap(),
            "https://[::1]:60081"
        );
        assert!(validate_proxy_url("http://localhost:8080/proxy").is_ok());
        assert!(validate_proxy_url("").is_err());
        assert!(validate_proxy_url("http://").is_err());
        assert!(validate_proxy_url("http://:8080").is_err());
        assert!(validate_proxy_url("http:///path").is_err());
        assert!(validate_proxy_url("socks5://127.0.0.1:1080").is_err());
        assert!(validate_proxy_url("http://127.0.0.1:8080\r\nInjected: 1").is_err());
        assert!(validate_proxy_url("http://127.0.0.1:8080 ").is_err());
        assert!(validate_proxy_url("http://127.0.0.1:0").is_err());
        assert!(validate_proxy_url("http://127.0.0.1:70000").is_err());
        assert!(validate_proxy_url("http://127.0.0.1\0:8080").is_err());
    }

    #[test]
    fn rejects_batch_script_programs_batbadbut() {
        assert!(reject_batch_script_program("cmd.exe").is_ok());
        assert!(reject_batch_script_program("powershell.exe").is_ok());
        assert!(reject_batch_script_program("/bin/sh").is_ok());
        assert!(reject_batch_script_program(r"C:\scripts\run.bat").is_err());
        assert!(reject_batch_script_program(r"C:\scripts\RUN.BAT").is_err());
        assert!(reject_batch_script_program(r"C:\scripts\run.cmd").is_err());
        assert!(reject_batch_script_program(r"C:\scripts\run.Cmd...  ").is_err());
        assert!(reject_batch_script_program("evil.bat . ").is_err());
        // R3-P1-4: NTFS ADS and CR/LF rejection
        assert!(reject_batch_script_program(r"C:\scripts\run.bat::$DATA").is_err());
        assert!(reject_batch_script_program("evil.exe:stream").is_err());
        assert!(reject_batch_script_program("cmd.exe\r\nevil").is_err());
    }

    #[test]
    fn quotes_cmd_exe_slash_s_slash_c_with_outer_quotes_without_msvcrt_escaping() {
        let git_cmd = r#""C:\Program Files\Git\bin\git.exe" status"#.to_string();
        let line = build_windows_command_line(
            "cmd.exe",
            &[
                "/d".to_string(),
                "/s".to_string(),
                "/c".to_string(),
                git_cmd.clone(),
            ],
        )
        .unwrap();
        assert_eq!(
            line,
            r#"cmd.exe /d /s /c ""C:\Program Files\Git\bin\git.exe" status""#
        );

        let full_cmd_path = r"C:\Windows\System32\cmd.exe";
        let trailing_bs = r#"echo "hello" & dir C:\foo\"#.to_string();
        let line2 = build_windows_command_line(
            full_cmd_path,
            &["/S".to_string(), "/C".to_string(), trailing_bs],
        )
        .unwrap();
        assert_eq!(
            line2,
            r#"C:\Windows\System32\cmd.exe /S /C "echo "hello" & dir C:\foo\""#
        );

        let without_s = build_windows_command_line(
            "cmd.exe",
            &["/c".to_string(), r#"echo "hi""#.to_string()],
        )
        .unwrap();
        assert_eq!(without_s, r#"cmd.exe /c "echo \"hi\"""#);
    }

    #[test]
    fn parses_x509_cert_and_computes_sha1_uppercase_thumbprint() {
        assert_eq!(
            sha1_uppercase_hex(b"abc"),
            "A9993E364706816ABA3E25717850C26C9CD0D89D"
        );
        // Minimal valid ASN.1 DER Certificate SEQUENCE { SEQUENCE{0x02,0x01,0x01}, SEQUENCE{0x05,0x00}, BIT STRING{0x00,0xAA} }
        let minimal_der: &[u8] = &[
            0x30, 0x0D, 0x30, 0x03, 0x02, 0x01, 0x01, 0x30, 0x02, 0x05, 0x00, 0x03, 0x02, 0x00,
            0xAA,
        ];
        let pem = encode_base64_pem_cert(minimal_der);
        let parsed_from_pem = parse_and_fingerprint_x509_cert(pem.as_bytes()).unwrap();
        let parsed_from_der = parse_and_fingerprint_x509_cert(minimal_der).unwrap();
        assert_eq!(parsed_from_pem.der, minimal_der);
        assert_eq!(parsed_from_pem.canonical_pem, pem);
        assert_eq!(
            parsed_from_pem.sha1_thumb_upper,
            parsed_from_der.sha1_thumb_upper
        );
        assert_eq!(parsed_from_pem.sha1_thumb_upper.len(), 40);

        assert!(parse_and_fingerprint_x509_cert(b"").is_err());
        assert!(parse_and_fingerprint_x509_cert(b"not a certificate").is_err());
        assert!(parse_and_fingerprint_x509_cert(&[0x30, 0x02, 0x05, 0x00]).is_err());
    }
}
