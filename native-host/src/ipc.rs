use serde_json::{json, Value};
use std::{
    fs::{File, OpenOptions},
    io::{BufRead, BufReader, Write},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};

fn pipe(ipc: &str) -> std::io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(format!(r"\\.\pipe\mpv-bridge-{ipc}"))
}

pub(crate) fn mpv(ipc: &str, command: Value) {
    if let Ok(mut f) = pipe(ipc) {
        let _ = writeln!(f, "{}", json!({"command": command}));
    }
}

pub(crate) enum Event {
    Opening,
    Ready,
    Property(Value),
    Exit,
    State(u64, Value),
    Catalog(String, Value),
}

#[derive(Clone)]
pub(crate) struct Notify {
    pub tx: smol::channel::Sender<Event>,
    pub generation: Arc<AtomicU64>,
}

impl Notify {
    pub(crate) fn send(&self, e: Event) -> bool {
        self.tx.send_blocking(e).is_ok()
    }
}

pub(crate) fn observe(
    ipc: &str,
    tx: &Notify,
    sidebar: Option<mpsc::Sender<(u64, Option<f64>)>>,
) -> std::io::Result<()> {
    // Streamlink resolves the channel before starting mpv.
    let attempts = if sidebar.is_none() { 1800 } else { 200 };
    let Some(mut f) = (0..attempts).find_map(|_| {
        pipe(ipc).ok().or_else(|| {
            thread::sleep(Duration::from_millis(50));
            None
        })
    }) else {
        return Ok(());
    };
    for (i, key) in [
        "fullscreen",
        "media-title",
        "user-data/host/sidebar",
        "user-data/host/clock",
        "ontop",
    ]
    .iter()
    .enumerate()
    {
        writeln!(f, "{}", json!({"command":["observe_property",i,key]}))?;
    }
    // A local/cached file may have started before we connected.
    writeln!(
        f,
        "{}",
        json!({"command":["get_property","time-pos"],"request_id":42})
    )?;
    for line in BufReader::new(f).lines() {
        if let Ok(v) = serde_json::from_str::<Value>(&line?) {
            let event = match v["event"].as_str() {
                Some("start-file") => {
                    tx.generation.fetch_add(1, Ordering::SeqCst);
                    Event::Opening
                }
                Some("playback-restart") => Event::Ready,
                Some("property-change") if v["name"] == "user-data/host/clock" => {
                    if let (Some(sender), Some(time)) = (&sidebar, v["data"].as_f64()) {
                        let _ = sender.send((tx.generation.load(Ordering::SeqCst), Some(time)));
                    }
                    continue;
                }
                Some("property-change") => Event::Property(v),
                None if v["request_id"] == 42 && v["data"].is_number() => Event::Ready,
                _ => continue,
            };
            if matches!(event, Event::Ready) {
                if let Some(sender) = &sidebar {
                    let _ = sender.send((tx.generation.load(Ordering::SeqCst), None));
                }
            }
            if !tx.send(event) {
                break;
            }
        }
    }
    Ok(())
}

const MAX_BACKOFF: Duration = Duration::from_secs(5);
const INITIAL_BACKOFF: Duration = Duration::from_millis(250);

fn next_backoff(current: Duration) -> Duration {
    if current.is_zero() {
        INITIAL_BACKOFF
    } else {
        (current * 2).min(MAX_BACKOFF)
    }
}

pub(crate) fn state_path(id: &str, vod: &str, full: bool, at: Option<f64>) -> String {
    if !full && !vod.is_empty() {
        if let Some(time) = at {
            return format!("state?ipc={id}&vod={vod}&at={time}");
        }
    }
    format!("state?ipc={id}")
}

type Tick = (u64, Option<f64>);

pub(crate) fn coalesce(first: Tick, rest: impl Iterator<Item = Tick>) -> Tick {
    rest.fold(first, |(generation, at), (next, time)| {
        match next.cmp(&generation) {
            std::cmp::Ordering::Less => (generation, at),
            std::cmp::Ordering::Greater => (next, time),
            std::cmp::Ordering::Equal => (generation, at.and(time)),
        }
    })
}

pub(crate) fn follow(base: String, id: String, signal: Notify, events: mpsc::Receiver<Tick>) {
    let Ok(client) = reqwest::blocking::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()
    else {
        return;
    };
    let (done, results) = mpsc::channel::<(u64, bool, bool)>();
    let mut synced = None;
    let mut vod = String::new();
    let mut refresh = Instant::now();
    let mut backoff = Duration::ZERO;
    let mut retry: Option<Tick> = None;
    let mut last_time = None;
    loop {
        let first = match retry.take() {
            Some(tick) => match events.recv_timeout(backoff) {
                Ok(event) => coalesce(tick, std::iter::once(event)),
                Err(mpsc::RecvTimeoutError::Timeout) => tick,
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            },
            None => match events.recv() {
                Ok(event) => event,
                Err(_) => return,
            },
        };
        let (gen, at) = coalesce(first, events.try_iter());
        if gen != signal.generation.load(Ordering::SeqCst) {
            continue;
        }
        let changed = synced != Some(gen);
        if changed {
            vod.clear();
            last_time = None;
        } else if vod.is_empty() || (at.is_some() && at == last_time) {
            continue;
        }
        while let Ok((generation, again, refreshing)) = results.try_recv() {
            if generation == gen {
                if refreshing {
                    // SWR background refresh in Deno bridge: re-check shortly to apply updates.
                    refresh = Instant::now() + Duration::from_secs(3);
                } else if !again {
                    refresh = Instant::now() + Duration::from_secs(900);
                }
            }
        }
        let path = state_path(&id, &vod, changed, at);
        let response = client
            .get(format!("{base}/replay/{path}"))
            .header("x-mpv-bridge", "1")
            .send()
            .and_then(|r| r.error_for_status()?.json::<Value>());
        if gen != signal.generation.load(Ordering::SeqCst) {
            continue;
        }
        let value = match response {
            Ok(value) => value,
            Err(err) => {
                if err.status() == Some(reqwest::StatusCode::CONFLICT) {
                    synced = None;
                }
                backoff = next_backoff(backoff);
                retry = Some((gen, at));
                continue;
            }
        };
        synced = Some(gen);
        backoff = Duration::ZERO;
        let current = value["id"].as_str().unwrap_or_default();
        let catalog = !current.is_empty() && (vod != current || Instant::now() >= refresh);
        vod = current.to_owned();
        let time = value["time"].as_f64();
        if changed || time != last_time || catalog || at.is_none() {
            last_time = time;
            if !signal.send(Event::State(gen, value)) {
                return;
            }
        }
        if catalog {
            refresh = Instant::now() + Duration::from_secs(30);
            let url = format!("{base}/replay/emotes?ipc={id}&vod={vod}");
            let (client, signal, done, vod) =
                (client.clone(), signal.clone(), done.clone(), vod.clone());
            thread::spawn(move || {
                if let Ok(data) = client
                    .get(url)
                    .header("x-mpv-bridge", "1")
                    .send()
                    .and_then(|r| r.error_for_status()?.json::<Value>())
                {
                    if gen == signal.generation.load(Ordering::SeqCst) {
                        let _ = done.send((gen, data["retry"] == true, data["refreshing"] == true));
                        let _ = signal.send(Event::Catalog(vod, data));
                    }
                }
            });
        }
    }
}
