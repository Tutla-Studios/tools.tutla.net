import "server-only";
import { fetchPublicImage, toDataUri } from "./safe-fetch";

const GREY =
  "data:image/svg+xml;base64," +
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="20" fill="#4a4a52"/></svg>`
  ).toString("base64");

/** Fetch an avatar URL safely for the legacy GET renderers; grey circle on failure. */
export async function legacyAvatar(url: string): Promise<string> {
  if (url.length > 2048) return GREY;
  const img = await fetchPublicImage(url);
  return img ? toDataUri(img) : GREY;
}
