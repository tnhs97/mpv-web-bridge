//! mpv ytdl_hook adapter. The player inherits a random token. The bridge
//! authorizes each exact extraction argument list for a single claim.
//! The bridge returns the original yt-dlp stdout, never a reconstructed playlist.
use std::io::{self, Read, Write};
use std::{env, net::TcpStream, process::Command, time::Duration};

fn claim() -> Option<Vec<u8>> {
    let ticket = env::var("MPV_YT_TICKET").ok()?;
    let port: u16 = env::var("MPV_YT_PORT").ok()?.parse().ok()?;
    let mut socket = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).ok()?;
    socket
        .set_read_timeout(Some(Duration::from_secs(27)))
        .ok()?;
    let args = env::args().skip(1).collect::<Vec<_>>().join("\0");
    write!(socket, "POST /yt/claim HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nX-Mpv-Ticket: {ticket}\r\nContent-Length: {}\r\n\r\n{args}", args.len()).ok()?;
    let mut response = Vec::new();
    socket
        .take(16 * 1024 * 1024)
        .read_to_end(&mut response)
        .ok()?;
    let end = response.windows(4).position(|s| s == b"\r\n\r\n")?;
    let headers = std::str::from_utf8(&response[..end])
        .ok()?
        .to_ascii_lowercase();
    let size: usize = headers
        .lines()
        .find_map(|s| s.strip_prefix("content-length:"))?
        .trim()
        .parse()
        .ok()?;
    if !headers.starts_with("http/1.1 200 ") || size == 0 || size != response.len() - end - 4 {
        return None;
    }
    Some(response.split_off(end + 4))
}

fn main() -> io::Result<()> {
    if let Some(json) = claim() {
        return io::stdout().lock().write_all(&json);
    }
    // Mismatch, timeout or bridge restart: run mpv's original command verbatim.
    let exe = env::var_os("MPV_YT_FALLBACK").ok_or(io::ErrorKind::NotFound)?;
    let status = Command::new(exe)
        .args(env::args_os().skip(1))
        .env_remove("MPV_YT_TICKET")
        .status()?;
    std::process::exit(status.code().unwrap_or(1));
}
