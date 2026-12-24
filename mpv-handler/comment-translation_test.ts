import { isNonEnglish } from "./comment-translation.ts";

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
