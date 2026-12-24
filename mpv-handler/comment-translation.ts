// Load the local detector only when the comments panel needs it.
const loadDetector = () => import("npm:eld@2.1.1/large").then((m) => m.default);
let detector: ReturnType<typeof loadDetector> | undefined;

export async function isNonEnglish(text: string): Promise<boolean> {
  const sample = text.replace(/https?:\/\/\S+|www\.\S+|@\S+/giu, " ")
    .replace(/[^\p{L}\p{M}'’]+/gu, " ").trim();
  if (!/\p{L}/u.test(sample)) return false;
  // Even a very short reply can be unambiguous in a non-Latin script.
  if (/^[^\p{Script=Latin}]+$/u.test(sample)) return true;
  if (
    /^(hola|gracias|bonjour|merci|danke|grazie|obrigad[oa]|xin chào|cảm ơn)$/iu
      .test(sample)
  ) return true;
  const eld = await (detector ??= loadDetector());
  const result = eld.detect(sample);
  return !!result.language && result.language !== "en" && result.isReliable();
}

export function blinkExecutable(): string | undefined {
  const home = Deno.env.get("USERPROFILE");
  const path = Deno.env.get("BLINK_TRANSLATE_EXE") ||
    `${home}\\Documents\\softs\\BlinkTranslate\\blink-translate.exe`;
  try {
    if (Deno.statSync(path).isFile) return path;
  } catch {
    // BlinkTranslate is optional.
  }
}

export async function translateComment(
  exe: string,
  text: string,
): Promise<string> {
  const child = new Deno.Command(exe, {
    args: ["translate", "--stdin", "--from", "auto", "--to", "English"],
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
    signal: AbortSignal.timeout(60000),
  }).spawn();
  const [output] = await Promise.all([
    child.output(),
    new Response(text).body!.pipeTo(child.stdin),
  ]);
  const translation = new TextDecoder().decode(output.stdout).trim();
  if (!output.success || !translation) throw new Error("BlinkTranslate failed");
  return translation;
}
