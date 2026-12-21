// The club's own Google sign-in link for the staff screens (league records /admin/ and club
// money /admin/finance/). Shown under a page's "sign in" message only on the hosts where the
// sign-in runs, and only while it is switched on and nobody is signed in with it
// (/api/auth/me answers 404 while it is off). `next` is where Google's sign-in returns:
// a plain /admin/… path (src/lib/members/login.js safeNext refuses anything else).
// The recruiting page keeps its own inline copy: its script must stay inline and its
// requests are pinned by tests/application-isolation.test.mjs.
export const SIGN_IN_HOSTS = ["kicksuiuc.com", "www.kicksuiuc.com"];

export async function offerGoogleSignIn(node, next) {
	if (!SIGN_IN_HOSTS.includes(location.hostname)) return;
	try {
		const res = await fetch("/api/auth/me", { credentials: "same-origin" });
		if (!res.ok || (await res.json()).signedIn) return;
	} catch { return; }
	const a = document.createElement("a");
	a.href = `/auth/login?next=${encodeURIComponent(next)}`;
	a.textContent = "구글 계정으로 로그인";
	a.style.display = "block";
	a.style.marginTop = "8px";
	node.append(a);
}
