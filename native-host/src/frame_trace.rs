//! Opt-in counters for changing 7TV frame IDs on the UI thread.
use std::{
    cell::RefCell,
    collections::HashMap,
    hash::{Hash, Hasher},
    path::Path,
};
thread_local! {
    static FRAMES:RefCell<Option<HashMap<String,(u64,usize)>>> = RefCell::new(std::env::var_os("MPV_SCROLL_TRACE").map(|_|HashMap::new()));
}
pub fn seen(url: &str, id: impl Hash) {
    if !url.starts_with("https://cdn.7tv.app/emote/") {
        return;
    }
    FRAMES.with(|cell| {
        let mut state = cell.borrow_mut();
        if let Some(map) = state.as_mut() {
            let mut hash = std::collections::hash_map::DefaultHasher::new();
            id.hash(&mut hash);
            let key = hash.finish();
            if let Some((old, count)) = map.get_mut(url) {
                if *old != key {
                    *count += 1;
                    *old = key;
                }
            } else {
                map.insert(url.to_owned(), (key, 0));
            }
        }
    });
}
pub fn finish(path: &Path) {
    FRAMES.with(|cell| {
        if let Some(map) = cell.borrow_mut().take() {
            let mut s = String::from("emote,changes\n");
            for (url, (_, n)) in map {
                if n > 0 {
                    s.push_str(&format!("{url},{n}\n"));
                }
            }
            let _ = std::fs::write(path.with_extension("frames"), s);
        }
    });
}
