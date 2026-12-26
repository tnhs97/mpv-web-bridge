import {
  extractYouTubeVideoId,
  parseInnerTubeCommentsPage,
  renderYouTubeCommentsHtml,
  seekMpvViaPipe,
} from "./yt-comments.ts";

function assertEq<T>(actual: T, expected: T, label = "") {
  if (actual !== expected) {
    throw new Error(`${label ? label + ": " : ""}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

Deno.test("extractYouTubeVideoId parses watch, youtu.be, shorts, live, and embed URLs", () => {
  assertEq(extractYouTubeVideoId("https://www.youtube.com/watch?v=jNQXAC9IVRw&t=12"), "jNQXAC9IVRw");
  assertEq(extractYouTubeVideoId("https://youtu.be/M7lc1UVf-VE?si=abc"), "M7lc1UVf-VE");
  assertEq(extractYouTubeVideoId("https://www.youtube.com/shorts/abcdefghijk"), "abcdefghijk");
  assertEq(extractYouTubeVideoId("https://www.youtube.com/live/1234567890_"), "1234567890_");
  assertEq(extractYouTubeVideoId("https://www.youtube.com/embed/1234567890-"), "1234567890-");
  assertEq(extractYouTubeVideoId("https://www.youtube.com/watch?v=short"), null);
  assertEq(extractYouTubeVideoId("https://example.com/watch?v=jNQXAC9IVRw"), null);
  assertEq(extractYouTubeVideoId("not a url"), null);
});

Deno.test("parseInnerTubeCommentsPage handles modern entities, creator heart, and legacy fallback", () => {
  const fixture = {
    frameworkUpdates: {
      entityBatchUpdate: {
        mutations: [
          {
            entityKey: "comment_key_1",
            payload: {
              commentEntityPayload: {
                properties: {
                  commentId: "c1",
                  content: { content: "Great video at 1:23!" },
                  publishedTime: "2 days ago",
                  toolbarStateKey: "tb_1",
                },
                author: {
                  displayName: "@alice",
                  avatarThumbnailUrl: "https://yt.example/a.jpg",
                  isCreator: true,
                },
                toolbar: {
                  likeCountNotliked: "42",
                  replyCount: "3",
                },
              },
            },
          },
          {
            entityKey: "tb_1",
            payload: {
              engagementToolbarStateEntityPayload: {
                heartState: "TOOLBAR_HEART_STATE_HEARTED",
              },
            },
          },
        ],
      },
    },
    onResponseReceivedEndpoints: [
      {
        reloadContinuationItemsCommand: {
          continuationItems: [
            {
              commentsHeaderRenderer: {
                sortMenu: {
                  sortFilterSubMenuRenderer: {
                    subMenuItems: [
                      { title: "Top comments", serviceEndpoint: { continuationCommand: { token: "tok_top" } } },
                      { title: "Newest first", serviceEndpoint: { continuationCommand: { token: "tok_new" } } },
                    ],
                  },
                },
              },
            },
            {
              commentThreadRenderer: {
                commentViewModel: {
                  commentViewModel: {
                    commentId: "c1",
                    pinnedText: "Pinned by creator",
                  },
                },
                replies: {
                  commentRepliesRenderer: {
                    contents: [
                      {
                        continuationItemRenderer: {
                          continuationEndpoint: { continuationCommand: { token: "tok_replies_1" } },
                        },
                      },
                    ],
                  },
                },
              },
            },
            {
              commentThreadRenderer: {
                comment: {
                  commentRenderer: {
                    commentId: "c2",
                    authorText: { simpleText: "@bob" },
                    contentText: { runs: [{ text: "Legacy " }, { text: "comment" }] },
                    publishedTimeText: { simpleText: "1 week ago" },
                    voteCount: { simpleText: "5" },
                    replyCount: 0,
                    authorIsChannelOwner: false,
                  },
                },
              },
            },
            {
              continuationItemRenderer: {
                continuationEndpoint: { continuationCommand: { token: "tok_next_page" } },
              },
            },
          ],
        },
      },
    ],
  };

  const parsed = parseInnerTubeCommentsPage(fixture);
  assertEq(parsed.comments.length, 2);
  assertEq(parsed.nextContinuation, "tok_next_page");
  assertEq(parsed.sortTokens?.length, 2);
  assertEq(parsed.sortTokens?.[1].token, "tok_new");

  const [c1, c2] = parsed.comments;
  assertEq(c1.id, "c1");
  assertEq(c1.author, "@alice");
  assertEq(c1.text, "Great video at 1:23!");
  assertEq(c1.likes, "42");
  assertEq(c1.replyCount, 3);
  assertEq(c1.isPinned, true);
  assertEq(c1.isHearted, true);
  assertEq(c1.isCreator, true);
  assertEq(c1.replyToken, "tok_replies_1");

  assertEq(c2.id, "c2");
  assertEq(c2.author, "@bob");
  assertEq(c2.text, "Legacy comment");
  assertEq(c2.isHearted, false);
});

Deno.test("seekMpvViaPipe rejects invalid input and returns false on NotFound without spawning PowerShell", async () => {
  assertEq(await seekMpvViaPipe("bad id!", 10), false);
  assertEq(await seekMpvViaPipe("valid_id", -1), false);
  // Runs without --allow-run, so any PowerShell fallback attempt would throw PermissionDenied.
  const nonexistent = await seekMpvViaPipe("nonexistent_test_pipe_999999", 15);
  assertEq(nonexistent, false);
});

Deno.test("comments HTML includes reply toggle reset, double-click guard, and sort sequencing", () => {
  const html = renderYouTubeCommentsHtml("jNQXAC9IVRw", "yt_abc12345");
  assertEq(html.includes('toggle.textContent = hiding ? viewLabel : "Hide replies"'), true);
  assertEq(html.includes("toggle.disabled = true;"), true);
  assertEq(html.includes("const seq = ++loadSeq;"), true);
  assertEq(html.includes("if (seq !== loadSeq) return;"), true);
  assertEq(html.includes('"X-MPV-Bridge": "1"'), true);
  assertEq(html.includes('"Load more replies"'), true);
});
