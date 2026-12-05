// @ts-nocheck: share/build.ts inlines this file into shared pages as plain JS, so it carries no types yet
// A div.toc filled by rehypeToc (htmlSchema.ts): picks the sidebar or the "Contents" fold by the room there is, marks the
// section being read (aria-current on its links), and closes the fold when a link is followed. Plain JS, shared with the
// share build, which inlines it with `export` stripped (as timeline.js). wide(host): true when there is room beside the column.
export function mountToc(host, opts) {
	const wide = (opts && opts.wide) || function () { return false; };
	const root = host.closest(".typeset, main") || document;
	const links = Array.prototype.slice.call(host.querySelectorAll("a[href^='#']"));
	const idOf = function (a) { return decodeURIComponent(a.getAttribute("href").slice(1)); };
	const heads = [];
	links.forEach(function (a) {
		const h = root.querySelector("#" + CSS.escape(idOf(a)));
		if (h && heads.indexOf(h) < 0) heads.push(h);
	});
	const layout = function () { host.dataset.toc = wide(host) ? "side" : "fold"; };
	// The scrolling box the headings are in (the page, or a viewer pane).
	const scroller = function () {
		let s = heads[0] && heads[0].parentElement;
		while (s && !(s.scrollHeight > s.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(s).overflowY))) s = s.parentElement;
		return s || document.scrollingElement;
	};
	const mark = function () {
		// The last heading whose top has passed the upper quarter of the view (the first one before any has), or the last
		// heading once the end is reached, which the last sections never get to the top.
		const line = innerHeight * 0.25;
		let cur = heads[0];
		for (let i = 0; i < heads.length; i++) {
			if (heads[i].getBoundingClientRect().top <= line) cur = heads[i];
			else break;
		}
		const s = scroller();
		if (heads.length && s && s.scrollTop > 0 && s.scrollTop + s.clientHeight >= s.scrollHeight - 2 && heads[heads.length - 1].getBoundingClientRect().top < innerHeight) cur = heads[heads.length - 1];
		links.forEach(function (a) {
			if (cur && idOf(a) === cur.id) a.setAttribute("aria-current", "true");
			else a.removeAttribute("aria-current");
		});
	};
	const close = function (e) {
		const fold = e.target.closest && e.target.closest("a") && host.querySelector("details.toc-fold");
		if (fold) fold.removeAttribute("open");
	};
	layout();
	mark();
	const io = new IntersectionObserver(mark, { rootMargin: "0px 0px -75% 0px", threshold: [0, 1] });
	heads.forEach(function (h) { io.observe(h); });
	const ro = new ResizeObserver(function () { layout(); mark(); });
	ro.observe(host.parentElement || document.documentElement);
	// The end of the page is reached with no heading crossing a line, so the observer is silent there.
	const sc = scroller();
	const onScroll = function () { mark(); };
	(sc === document.scrollingElement ? window : sc).addEventListener("scroll", onScroll, { passive: true });
	host.addEventListener("click", close);
	return {
		destroy: function () {
			io.disconnect();
			ro.disconnect();
			(sc === document.scrollingElement ? window : sc).removeEventListener("scroll", onScroll);
			host.removeEventListener("click", close);
		},
	};
}
