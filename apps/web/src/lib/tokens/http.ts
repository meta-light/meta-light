const HEADERS = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130 Safari/537.36" };
// Workers run six fetches at a time and queue the rest, so this also covers time spent queued.
const TIMEOUT_MS = 45_000;

export async function request(url: string, allow: number[] = []): Promise<Response> {
  const res = await fetch(url, { headers: HEADERS, cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok && !allow.includes(res.status)) {
    await res.body?.cancel();
    throw new Error(`${res.status} ${url}`);
  }
  return res;
}

export const getJson = async (url: string): Promise<any> => (await request(url)).json();

export async function flight(url: string): Promise<string> {
  const html = await (await request(url)).text();
  let out = "";
  for (const [, chunk] of html.matchAll(/self\.__next_f\.push\((\[[\s\S]*?\])\)<\/script>/g)) {
    const arr = JSON.parse(chunk!);
    if (typeof arr[1] === "string") out += arr[1];
  }
  return out;
}

function jsonAt<T>(text: string, start: number): T {
  let depth = 0, inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error("unbalanced JSON");
}

export function jsonAfter<T>(text: string, anchor: string): T {
  const i = text.indexOf(anchor);
  if (i < 0) throw new Error(`anchor not found: ${anchor}`);
  return jsonAt<T>(text, text.slice(i).search(/[[{]/) + i);
}
