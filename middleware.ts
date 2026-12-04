// Vercel Routing Middleware (vercel.com/docs/routing-middleware): runs at
// Vercel's edge before the static files, which vercel.json's rewrites cannot
// do. Only the hub's home page passes through here (`config.matcher`).
//
// WHY. A person who pastes the hub's address (https://floyd.civic.social) into
// Mastodon's search makes their server fetch that address asking for
// ActivityPub JSON. The home page is the static index.html, which Vercel serves
// before any rewrite runs, so the server got the website and found nothing,
// while the bare name (found through WebFinger) worked. Ben's report,
// 2026-12-03. Such a request now gets the hub's fediverse account (/ap/hub),
// as a site like bengo.pub answers at its root. A browser never asks for
// these types, so people still get the website.
//
// The answer is a redirect to the account's own address (/ap/hub), which
// Mastodon and other servers follow. A rewrite (PR 28) reached the API
// function but with the request's address still "/", so the kernel answered
// with the API's index instead of the account (checked on dev, 2026-12-03).

export const config = { matcher: "/" };

/** Whether `accept` asks for ActivityPub JSON (Mastodon, GoToSocial, Misskey and the rest send one of these). */
export function wantsActivityPub(accept: string | null): boolean {
  return /application\/(activity|ld)\+json/i.test(accept ?? "");
}

export default function middleware(request: Request): Response | undefined {
  if (request.method !== "GET" && request.method !== "HEAD") return undefined;
  if (!wantsActivityPub(request.headers.get("accept"))) return undefined;
  return new Response(null, {
    status: 302,
    headers: { location: new URL("/ap/hub", request.url).href, vary: "Accept" },
  });
}
