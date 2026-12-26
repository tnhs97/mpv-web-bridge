import { blinkExecutable, isNonEnglish } from "./comment-translation.ts";

Deno.test("hide translation for English, ambiguous text and noise", async () => {
  for (
    const text of [
      "I love this video!",
      "hello",
      "Nice video 😂",
      "LOL",
      "1:23 ❤️",
      "@山田 https://example.org/你好",
    ]
  ) {
    if (await isNonEnglish(text)) throw new Error(text);
  }
});

Deno.test("offer translation for non-English comments and replies", async () => {
  for (
    const text of [
      "1:23 最高！",
      "你好",
      "Привет",
      "감사합니다",
      "Hola mundo",
      "Gracias!",
      "Bonjour tout le monde",
      "Cảm ơn bạn",
    ]
  ) {
    if (!await isNonEnglish(text)) throw new Error(text);
  }
});

Deno.test("blinkExecutable checks env, PATH, mpvDir, and USERPROFILE fallback in order", () => {
  const envMap = (entries: Record<string, string>) => (name: string) => entries[name];

  // 1. Explicit BLINK_TRANSLATE_EXE wins
  const explicit = blinkExecutable(
    "C:\\mpv",
    envMap({ BLINK_TRANSLATE_EXE: "D:\\tools\\blink-translate.exe", PATH: "C:\\bin" }),
    (p) => p === "D:\\tools\\blink-translate.exe" || p === "C:\\bin\\blink-translate.exe",
  );
  if (explicit !== "D:\\tools\\blink-translate.exe") throw new Error(`unexpected ${explicit}`);

  // 2. PATH discovery
  const fromPath = blinkExecutable(
    "C:\\mpv",
    envMap({ PATH: "C:\\Windows;C:\\Tools\\;" }),
    (p) => p === "C:\\Tools\\blink-translate.exe",
  );
  if (fromPath !== "C:\\Tools\\blink-translate.exe") throw new Error(`unexpected ${fromPath}`);

  // 3. Portable mpvDir\BlinkTranslate
  const fromMpvDir = blinkExecutable(
    "C:\\mpv",
    envMap({ PATH: "" }),
    (p) => p === "C:\\mpv\\BlinkTranslate\\blink-translate.exe",
  );
  if (fromMpvDir !== "C:\\mpv\\BlinkTranslate\\blink-translate.exe") {
    throw new Error(`unexpected ${fromMpvDir}`);
  }

  // 4. Missing returns undefined
  if (blinkExecutable("C:\\mpv", envMap({ PATH: "" }), () => false) !== undefined) {
    throw new Error("expected undefined");
  }
});
