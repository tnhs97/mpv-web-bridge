# What yt-dlp can add to the five supported sites

30 December 2026 · Local yt-dlp 2026.12.12 · [Upstream list](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md)

**Start with Preview playlist.** On a playlist or channel listing, show a short list of titles, let me remove entries, then append the rest to the current mpv playlist. A normal click should still send one video. This would save selecting every thumbnail by hand and make a queue easier to recognize before its videos play.

The list describes 37 extractors across five sites. One extractor can cover several URL forms. Several extractors can handle one site. The local executable also lists three internal YouTube entries for consent and truncated links. Those do not add viewing features. The italic site name in the upstream list identifies a netrc login entry.

## What worked here

I ran the installed executable with configuration disabled, flat listing enabled, a two-entry limit and title, ID and URL output. These were public listing tests without browser cookies. They did not download the videos or test private feeds.

| Input | Result | What to do with it |
| --- | --- | --- |
| [YouTube playlist](https://www.youtube.com/playlist?list=PL590L5WQmH8fJ54F369BLDSqIwcs-TCfs) | Two titled watch links, including 2016 — Year in Search. YouTube reported five unavailable videos hidden. | Show available entries and keep the warning. |
| YouTube search for mpv player shortcuts | Two titled watch links. | Offer a short result picker on demand. |
| [Twitch archives](https://www.twitch.tv/caedrel/videos?filter=archives) | Two VOD links. One ID was v2973002131 and its URL ended in /videos/2973002131. | Use the returned URL. Building one from the ID would produce the wrong path. |
| [Kick videos](https://kick.com/xqc/videos) | Two recording links with channel and UUID. | Keep the channel in the URL so the replay panel can find the recording. |

The mixed queue already accepts individual videos from all five sites. The collection preview and the other improvements below are proposals.

## YouTube · 17 entries

| Extractors | Useful change |
| --- | --- |
| youtube, YoutubeYtBe, YoutubeLivestreamEmbed | Keep the current watch, short link, Shorts and live behavior. Resolve embedded players on enabled pages. Preserve timestamps for single playback. |
| youtube:clip | Send the actual Clip URL and respect its start and end. A Clip is a bounded excerpt, distinct from a Short. Test that mpv stops at the clip boundary before advertising support. |
| youtube:playlist, youtube:tab, youtube:user | Preview a playlist, channel Videos tab, Shorts tab or channel uploads. Offer “from this video” when the current watch link includes a list. Preserve source order. |
| youtube:watchlater, youtube:favorites | Offer explicit pickers for Watch Later and Liked Videos. These are the most useful private sources for an existing queue. |
| youtube:subscriptions, youtube:recommended, youtube:history, youtube:notif | Let me pick recent videos from these feeds. Skip notifications without a video. Keep results temporary and avoid background account scans. |
| youtube:search, youtube:search_url | Show a few results for typed text or use the current search URL to retain filters. Queue only the rows I choose. |
| youtube:music:search_url, youtube:shorts:pivot:audio | Optional music search by section, or a list of Shorts using the same sound. The latter finds related videos. It does not isolate an audio track. |

## Twitch · 7 entries

| Extractors | Useful change |
| --- | --- |
| twitch:vod, twitch:clips, twitch:stream | Keep individual recordings and clips queueable. Preserve a shared VOD time on single playback. Keep live channels on the separate Streamlink and Chatterino path. |
| twitch:collection, twitch:videos:collections | Show a channel's collections and let me pick one in broadcast order. Useful for a tournament or multi-part playthrough. |
| twitch:videos, twitch:videos:clips | Preview recent archives, highlights or clips. Offer oldest-first for catching up and preserve the selected channel filter when supported. |

See [Twitch URL handling](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/twitch.py).

## Kick · 5 entries

| Extractors | Useful change |
| --- | --- |
| kick:live, kick:vod, kick:clip | Distinguish channel URLs with a clip query from live channels. Version 2.9.3 already handles that distinction. Keep native live launching and replay for recordings. |
| kick:videos, kick:clips | Preview a channel's latest recordings or clips. Offer a batch picker and skip unavailable or expired entries. A listing does not guarantee replay availability. |

See [Kick URL handling](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/kick.py).

## X / Twitter · 7 entries

| Extractors | Useful change |
| --- | --- |
| twitter | Add “this video” and “all videos in this post” for multi-video posts. Preserve a /video/2 link and first verify that the extractor actually respects the index under the chosen playlist options. |
| twitter:spaces, twitter:broadcast | Open available Spaces as audio. Route recorded broadcasts to the queue after verifying they are archived. Keep live broadcasts separate. |
| twitter:card, twitter:amplify, twitter:event, twitter:shortener | Resolve embedded players and short links on an explicit click. Show the final source and apply the existing site rules before appending. Do not turn on automatic handling for every shortened URL. |

See [Twitter URL handling](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/twitter.py).

## Reddit · 1 entry

**Reddit** handles post permalinks. Prefer the post over a raw media URL so extraction can recover title and separate audio and video where available. Add a feed-card action for video posts even before the browser creates a video element. Resolve crossposts and check linked hosts before queuing. A subreddit feed would need its own browser-side selection logic. The list has no dedicated subreddit extractor. See [Reddit URL handling](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/reddit.py).

## Implementation order

1. Add a bounded listing request to the bridge. Use the chosen URL, return at most 50 titles and playable links, report skipped rows, and require a click before appending. Keep single-video extraction and its existing cache independent.
2. Give queued entries readable titles in the stock mpv playlist. Keep URLs as the playback source and use video IDs only for deduplication within the preview. Preserve deliberate repeats across appends.
3. Reuse the picker for Twitch collections, Kick archives and explicit YouTube account feeds. Then handle individual YouTube Clips, X post indices and Reddit feed cards.
4. Test private sources with the intended Firefox profile before exposing them. Defer notifications, history and sound-based browsing until there is a regular use for them.

## Cookie handling

The active local mpv override selects Firefox. The [cache configuration parser](../mpv-handler/youtube-cache.ts) recognizes that setting and supplies it to yt-dlp. The userscript sends links and playback options. It does not copy session cookies into the bridge. A new listing command must explicitly reuse the configured cookie source when requested. The current single-video cache passes a no-playlist option, so it cannot serve as the listing command unchanged. Private account access was not tested. Keep cookies, feed contents and signed URLs out of logs.
