/* motion.js — transitions.dev-style micro-interactions for the ZCode Accounts app.
 * Plain classic script (no frameworks, no build step): exposes window.zcaMotion.
 * Pairs with motion.css; live demo in motion-demo.html.
 *
 * Every helper is markup-agnostic and safe to call repeatedly / mid-animation:
 * it starts from the element's CURRENT state, never stacks animations, and
 * cleans up the listeners and classes it adds.
 *
 * API
 * ── zcaMotion.tabs(tablistEl, {panels}) → {select, open, sync, destroy, current}
 *     Sliding pill/underline indicator + cross-fading panels.
 *     open(panelEl) shows a panel with no tab of its own (a settings page
 *     behind a button): no tab selected, indicator hidden, same cross-fade.
 *     Markup: tab buttons ([role=tab] or [data-tab]) inside tablistEl; panels
 *     container either passed as opts.panels or referenced from
 *     tablistEl[data-panels="<id>"]; panels linked to tabs via
 *     aria-controls/data-panel or by matching order. Follows aria-selected
 *     changes on its own; or call .select(tabEl | name).
 * ── zcaMotion.setNumber(el, text, prevText) → Promise
 *     "Number subtle change": diffs old vs new text character by character;
 *     only changed characters cross-fade (old out up, new in from below,
 *     ≤ 6px). Works with tabular numbers and strings like "61.3%", "1.84M",
 *     "12:40". Final state is one plain text node; aria-label carries the
 *     full value while animating. el must be text-only. prevText is the
 *     value the element showed BEFORE it was (re)rendered — it lets a caller
 *     that rebuilds its DOM animate from the old figure instead of from the
 *     element's own text (which already is the new one); it is only consulted
 *     for elements this helper has never touched, so an interrupted swap
 *     always continues from its own last target.
 * ── zcaMotion.setBar(fillEl, fraction, from)
 *     Bar fill via transform: scaleX() from the current to the new value
 *     (transform-origin left; CSS transition retargets mid-flight). `from`
 *     seeds a freshly rendered fill (no inline transform yet) with a start
 *     value — 0 for "fill on load", the old fraction for "old → new on
 *     refresh" — and is ignored for fills that already have a transform.
 * ── zcaMotion.expand(el, open) → Promise
 *     "Card resize": height via grid-template-rows 0fr → 1fr on a
 *     .zca-expand wrapper with exactly ONE child; content fades with it.
 * ── zcaMotion.stagger(elements, {max = 6, step = 40}) → Promise
 *     First-load rise (6px) + fade; only the first `max` elements get an
 *     i * step delay (step capped at 40 ms).
 * ── zcaMotion.dissolve(el) → Promise
 *     Row blurs (4px) + fades while collapsing to 0 height (measured);
 *     caller removes the element from the DOM after it resolves.
 * ── zcaMotion.buttonState(buttonEl, 'loading' | 'done' | 'idle')
 *     'done' auto-returns to 'idle' after ~1.2 s. Call it once with 'idle'
 *     at setup: that reserves the 14px icon slot so the width never jumps.
 * ── zcaMotion.spinnerToCheck(buttonEl) → Promise
 *     loading → spinner-to-check morph (stroke-dasharray) → idle.
 * ── zcaMotion.toast(message, {kind = 'info' | 'success' | 'error', timeout})
 *     → the toast element. Fixed bottom stack, rise + fade + scale(.98→1)
 *     on open, ease-in on close, role="status" ("alert" for errors),
 *     max 3 visible, click dismisses, auto-closes after `timeout`
 *     (default 3.2 s, errors 5 s). Drop-in replacement for alert():
 *     zcaMotion.toast(msg).
 * ── zcaMotion.spin(iconEl, on)
 *     Refresh icon spins while loading; on off it finishes the current turn
 *     with a short ease-out and leaves no transform behind.
 * ── zcaMotion.reduced() → true when prefers-reduced-motion OR static capture
 * ── zcaMotion.isStatic() → true for static captures (see below)
 *
 * Reduced motion: CSS caps durations at ≤ 120 ms and drops movement; the JS
 * checks matchMedia too and renders instant / opacity-only states.
 *
 * Static-capture guard: with `?static` or `#…&static` in the URL, or a
 * data-static attribute on <html>, every helper renders its FINAL state
 * instantly (the screenshot script must never catch something mid-animation).
 */
(function () {
	"use strict";

	/* ---------- environment ---------- */

	const mqReduce = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
	const WAAPI = typeof Element !== "undefined" && typeof Element.prototype.animate === "function";

	/** Static capture: the screenshot script must see final states only. */
	function isStatic() {
		const doc = document.documentElement;
		if (doc && (doc.hasAttribute("data-static") || doc.hasAttribute("data-m-static"))) return true;
		// `?static` in the query, or `#tab&static` in the hash.
		const re = /(?:^|[?&])static(?:$|[&=])/;
		return re.test(location.search) || re.test(location.hash);
	}

	function prefersReduced() { return !!(mqReduce && mqReduce.matches); }

	/** True when no movement is allowed (reduced motion or static capture). */
	function reduced() { return prefersReduced() || isStatic(); }

	/** Tag <html> so the CSS side also switches to final-state rendering. */
	function markStatic() {
		if (isStatic() && !document.documentElement.hasAttribute("data-m-static")) {
			document.documentElement.setAttribute("data-m-static", "");
		}
	}
	markStatic();

	/* Timing/easing read from the CSS custom properties (single source of truth). */
	function cssVal(name, fallback) {
		try {
			const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
			if (v) return v;
		} catch {}
		return fallback;
	}
	function cssMs(name, fallback) {
		const v = cssVal(name, "");
		const m = /^([\d.]+)ms$/.exec(v) || /^([\d.]+)s$/.exec(v);
		return m ? parseFloat(m[1]) * (v.endsWith("ms") ? 1 : 1000) : fallback;
	}
	const dur = {
		fast: () => cssMs("--m-fast", 140),
		base: () => cssMs("--m-base", 200),
		slow: () => cssMs("--m-slow", 260),
	};
	const ease = {
		out: () => cssVal("--m-ease-out", "cubic-bezier(.2,.8,.2,1)"),
		in: () => cssVal("--m-ease-in", "cubic-bezier(.4,0,1,1)"),
	};
	/** Reduced motion: durations are capped at 120 ms and eased linearly. */
	const rmDur = (ms) => prefersReduced() ? Math.min(ms, 120) : ms;

	/* ---------- WAAPI plumbing: one controlled animation per element ---------- */

	const currentAnim = new WeakMap();

	/** Cancel the element's previous controlled animation, then animate. */
	function play(el, keyframes, options) {
		const prev = currentAnim.get(el);
		if (prev) { try { prev.cancel(); } catch {} }
		if (!WAAPI) return null;
		const a = el.animate(keyframes, options);
		currentAnim.set(el, a);
		a.finished.catch(() => {}); // cancelled runs reject; that's expected
		return a;
	}

	/** Resolve when the animation ends; backstop for cancelled/hidden-tab runs. */
	function settle(a, ms) {
		return new Promise((resolve) => {
			let done = false;
			const fin = () => { if (!done) { done = true; resolve(); } };
			if (a) a.finished.then(fin, fin);
			setTimeout(fin, ms + 120);
		});
	}

	function computedTransform(el) {
		const t = getComputedStyle(el).transform;
		return !t || t === "none" ? "none" : t;
	}

	/** Cancel the element's controlled animation (instant states must win). */
	function stopAnim(el) {
		const prev = currentAnim.get(el);
		if (prev) { try { prev.cancel(); } catch {} }
	}

	/* ---------- tabs: sliding indicator + cross-fading panels ---------- */

	function tabs(tablistEl, opts = {}) {
		if (!tablistEl) return null;
		tablistEl.classList.add("zca-tabs");

		const tabEls = () => Array.from(tablistEl.querySelectorAll("[role='tab'], [data-tab]"))
			.filter((t) => t !== null && tablistEl.contains(t));

		// indicator (re-use one that is already there)
		let ind = tablistEl.querySelector(":scope > .zca-tab-indicator");
		if (!ind) {
			ind = document.createElement("div");
			ind.className = "zca-tab-indicator";
			ind.setAttribute("aria-hidden", "true");
			tablistEl.appendChild(ind);
		}

		// panels container
		let panelBox = opts.panels || null;
		if (!panelBox) {
			const ref = tablistEl.getAttribute("data-panels");
			if (ref) panelBox = document.getElementById(ref);
		}
		if (panelBox) {
			panelBox.classList.add("zca-panels");
			for (const p of panelBox.children) p.classList.add("zca-panel");
		}

		const active = () => {
			const ts = tabEls();
			return ts.find((t) => t.getAttribute("aria-selected") === "true")
				|| ts.find((t) => t.classList.contains("on") || t.classList.contains("active"))
				|| ts[0];
		};

		function panelFor(tabEl) {
			if (!panelBox || !tabEl) return null;
			const id = tabEl.getAttribute("aria-controls") || tabEl.dataset.panel;
			if (id) {
				const byId = panelBox.querySelector("#" + (window.CSS && CSS.escape ? CSS.escape(id) : id));
				if (byId) return byId;
			}
			const panels = Array.from(panelBox.children);
			return panels[tabEls().indexOf(tabEl)] || null;
		}

		/** Put the indicator under `tabEl`; `animate` slides, otherwise snaps. */
		function place(tabEl, animate) {
			if (!tabEl) return;
			const tr = tablistEl.getBoundingClientRect();
			const r = tabEl.getBoundingClientRect();
			const x = r.left - tr.left + tablistEl.scrollLeft;
			const s = tr.width ? r.width / tr.width : 1;
			const target = `translateX(${x}px) scaleX(${s})`;
			// a slide interrupted mid-flight must continue from where it is
			const prev = currentAnim.get(ind);
			if (prev && prev.playState === "running") {
				try { prev.commitStyles(); } catch {}
				try { prev.cancel(); } catch {}
			}
			if (isStatic() || prefersReduced() || !WAAPI || !animate) {
				ind.style.transform = target;
				return;
			}
			const a = play(ind, [{ transform: computedTransform(ind) }, { transform: target }],
				{ duration: rmDur(dur.base()), easing: prefersReduced() ? "linear" : ease.out(), fill: "both" });
			if (a) a.finished.then(() => { ind.style.transform = target; }, () => {});
		}

		let currentTab = null;
		let currentPanel = null;

		/** Cross-fade panels: old fades out overlaid, new rises in (≤ 4px). */
		function showPanel(tabEl, animate) {
			showPanelEl(panelFor(tabEl), animate);
		}
		function showPanelEl(target, animate) {
			if (!panelBox || !target) return;
			currentPanel = target;
			const canMove = animate && WAAPI && !isStatic() && !prefersReduced();
			for (const p of Array.from(panelBox.children)) {
				if (p === target) continue;
				if (p.hidden) { p.classList.remove("zca-leaving"); continue; }
				if (canMove) {
					p.classList.add("zca-leaving");
					const a = play(p, [{ opacity: getComputedStyle(p).opacity }, { opacity: 0 }],
						{ duration: dur.fast(), easing: ease.in(), fill: "both" });
					const done = () => {
						if (currentPanel !== p) { p.hidden = true; p.classList.remove("zca-leaving"); }
					};
					a.finished.then(done, done);
					setTimeout(done, dur.fast() + 120);
				} else {
					p.hidden = true;
					p.classList.remove("zca-leaving");
				}
			}
			target.classList.remove("zca-leaving");
			target.hidden = false;
			if (canMove) {
				play(target, [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }],
					{ duration: rmDur(dur.base()), easing: prefersReduced() ? "linear" : ease.out(), fill: "both" });
			} else {
				stopAnim(target);
				target.style.opacity = "";
				target.style.transform = "";
			}
		}

		function select(t, animate = true) {
			const ts = tabEls();
			const tab = typeof t === "string"
				? ts.find((x) => x.dataset.tab === t || x.id === t || x.textContent.trim() === t)
				: t;
			if (!tab || tab === currentTab) return;
			const fromNone = currentTab === null;
			currentTab = tab;
			for (const x of ts) x.setAttribute("aria-selected", x === tab ? "true" : "false");
			ind.style.opacity = "";
			place(tab, animate && !fromNone); // back from a tab-less panel: the indicator reappears in place
			showPanel(tab, animate);
		}

		/**
		 * Show a panel that has no tab (a settings page opened from a button):
		 * no tab is selected, the indicator hides, panels cross-fade as usual.
		 * Selecting any tab afterwards returns to the normal state.
		 */
		function open(panelEl, animate = true) {
			if (!panelEl) return;
			currentTab = null;
			for (const x of tabEls()) x.setAttribute("aria-selected", "false");
			ind.style.opacity = "0";
			showPanelEl(panelEl, animate);
		}

		/** External aria-selected / class changes land here. Nothing selected (a tab-less panel is open) is left alone. */
		function sync(animate = true) {
			const act = tabEls().find((t) => t.getAttribute("aria-selected") === "true" || t.classList.contains("on") || t.classList.contains("active"));
			if (act && act !== currentTab) select(act, animate);
		}

		const mo = new MutationObserver((muts) => {
			for (const m of muts) {
				if (m.attributeName === "aria-selected" || m.attributeName === "class") { sync(true); break; }
			}
		});
		mo.observe(tablistEl, { subtree: true, attributes: true, attributeFilter: ["aria-selected", "class"] });

		const onResize = () => place(currentTab, false);
		window.addEventListener("resize", onResize);

		// initial state: indicator placed instantly, panels settled
		currentTab = active();
		place(currentTab, false);
		showPanel(currentTab, false);
		if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => place(currentTab, false));

		return {
			select,
			open,
			sync,
			destroy() { mo.disconnect(); window.removeEventListener("resize", onResize); },
			get current() { return currentTab; },
		};
	}

	/* ---------- setNumber: only changed characters cross-fade ---------- */

	const numState = new WeakMap(); // el -> { text, run }

	function setNumber(el, newText, prevText = null) {
		const text = String(newText ?? "");
		return new Promise((resolve) => {
			if (!el) return resolve();
			markStatic();
			// prevText only seeds elements this helper has never animated; an
			// interrupted swap always resumes from its own last target.
			const old = prevText != null && !numState.has(el)
				? String(prevText)
				: (numState.get(el)?.text ?? el.textContent ?? "");
			numState.set(el, { text, run: null });
			if (old === text) return resolve();
			if (isStatic() || !WAAPI) { // final state instantly
				el.textContent = text;
				return resolve();
			}

			const reducedNow = prefersReduced();
			const move = reducedNow ? 0 : 6; // px; reduced motion never moves
			const durMs = reducedNow ? 100 : dur.base();

			el.setAttribute("aria-label", text); // accessible value during the swap
			const chars = [];
			const n = Math.max(old.length, text.length);
			for (let i = 0; i < n; i++) {
				const o = old[i] ?? "";
				const w = text[i] ?? "";
				chars.push(o === w ? { ch: w } : { o, w });
			}
			const frag = document.createDocumentFragment();
			const runs = [];
			for (const c of chars) {
				const s = document.createElement("span");
				s.className = "zca-ch";
				if ("ch" in c) {
					s.textContent = c.ch;
				} else {
					// the new char is the in-flow content (defines width); the old
					// char overlays it and slides out
					if (c.w) {
						const win = document.createElement("span");
						win.className = "zca-ch-in";
						win.textContent = c.w;
						s.appendChild(win);
					} else {
						// char disappears: keep the old one in flow, it slides out
						s.textContent = c.o;
						s.classList.add("zca-ch-gone");
					}
					if (c.o && c.w) {
						const out = document.createElement("span");
						out.className = "zca-ch-out";
						out.textContent = c.o;
						s.appendChild(out);
					}
					runs.push(s);
				}
				frag.appendChild(s);
			}
			el.textContent = "";
			el.appendChild(frag);

			const anims = [];
			for (const s of runs) {
				if (s.classList.contains("zca-ch-gone")) { animor(s, "out"); continue; }
				const inEl = s.querySelector(".zca-ch-in");
				const outEl = s.querySelector(".zca-ch-out");
				if (inEl) animor(inEl, "in");
				if (outEl) animor(outEl, "out");
			}
			function animor(target, dir) {
				const kf = dir === "in"
					? [{ opacity: 0, transform: `translateY(${move}px)` }, { opacity: 1, transform: "none" }]
					: [{ opacity: 1, transform: "none" }, { opacity: 0, transform: `translateY(${-move}px)` }];
				const a = play(target, kf, {
					duration: durMs,
					easing: reducedNow ? "linear" : (dir === "in" ? ease.out() : ease.in()),
					fill: "both",
				});
				if (a) anims.push(a);
			}

			const run = { settled: false };
			numState.set(el, { text, run });
			setTimeout(() => {
				if (numState.get(el)?.run !== run) return resolve(); // superseded
				el.textContent = text; // one plain text node again
				el.removeAttribute("aria-label");
				run.settled = true;
				resolve();
			}, durMs + 20);
		});
	}

	/* ---------- setBar: scaleX from the current to the new fraction ---------- */

	function setBar(fillEl, fraction, from = null) {
		if (!fillEl) return;
		markStatic();
		const f = Math.max(0, Math.min(1, Number(fraction) || 0));
		fillEl.classList.add("zca-bar-fill");
		fillEl.style.width = "100%"; // the fill now scales, not resizes
		if (isStatic()) { fillEl.style.transform = `scaleX(${f})`; return; }
		if (from != null && !fillEl.style.transform) {
			// Freshly rendered fill: commit the start value before transitioning,
			// so "old → new" survives a caller that rebuilds its DOM.
			fillEl.style.transition = "none";
			fillEl.style.transform = `scaleX(${Math.max(0, Math.min(1, Number(from) || 0))})`;
			void fillEl.offsetWidth;
			fillEl.style.transition = "";
		}
		// rAF so a freshly inserted fill transitions from its rendered state
		requestAnimationFrame(() => { fillEl.style.transform = `scaleX(${f})`; });
	}

	/* ---------- expand: card resize via grid-template-rows ---------- */

	function expand(el, open) {
		return new Promise((resolve) => {
			if (!el) return resolve();
			markStatic();
			el.classList.add("zca-expand");
			const target = !!open;
			const wasOpen = el.classList.contains("zca-open");
			if (target === wasOpen) return resolve();
			el.classList.toggle("zca-open", target);
			if (isStatic()) return resolve(); // final state instantly
			let done = false;
			const fin = () => {
				if (done) return;
				done = true;
				el.removeEventListener("transitionend", onEnd);
				resolve();
			};
			const onEnd = (e) => {
				if (e.target === el && e.propertyName === "grid-template-rows") fin();
			};
			el.addEventListener("transitionend", onEnd);
			setTimeout(fin, dur.slow() + 60); // backstop (hidden tab, reduced motion)
		});
	}

	/* ---------- stagger: first-load rise + fade ---------- */

	function stagger(elements, opts = {}) {
		const list = Array.from(elements || []);
		markStatic();
		if (!list.length || !WAAPI || isStatic()) return Promise.resolve();
		const max = Math.max(1, opts.max ?? 6);
		const step = Math.max(0, Math.min(40, opts.step ?? 40));
		const reducedNow = prefersReduced();
		const move = reducedNow ? 0 : 6; // reduced motion: opacity only
		const durMs = reducedNow ? 100 : dur.base();
		const easing = reducedNow ? "linear" : ease.out();
		return Promise.all(list.map((el, i) => {
			const from = Number(getComputedStyle(el).opacity);
			const delay = i < max ? i * step : 0;
			const a = play(el,
				[{ opacity: from, transform: `translateY(${move}px)` }, { opacity: 1, transform: "none" }],
				{ duration: durMs, delay, easing, fill: "both" });
			return settle(a, durMs + delay);
		}));
	}

	/* ---------- dissolve: blur + fade + measured collapse ---------- */

	function dissolve(el) {
		return new Promise((resolve) => {
			if (!el || !el.isConnected) return resolve();
			markStatic();
			const prev = currentAnim.get(el);
			if (prev) { try { prev.cancel(); } catch {} }
			if (isStatic() || !WAAPI) return resolve();
			const reducedNow = prefersReduced();
			const durMs = reducedNow ? 120 : dur.slow();
			const easing = reducedNow ? "linear" : ease.in();
			let a;
			if (reducedNow) {
				// no movement: fade only
				a = el.animate([{ opacity: 1 }, { opacity: 0 }],
					{ duration: durMs, easing, fill: "forwards" });
			} else {
				const cs = getComputedStyle(el);
				el.style.overflow = "hidden";
				a = el.animate([{
					height: el.offsetHeight + "px",
					opacity: cs.opacity || 1,
					filter: "blur(0px)",
					paddingTop: cs.paddingTop,
					paddingBottom: cs.paddingBottom,
					borderTopWidth: cs.borderTopWidth,
					borderBottomWidth: cs.borderBottomWidth,
					marginTop: cs.marginTop,
					marginBottom: cs.marginBottom,
				}, {
					height: "0px",
					opacity: 0,
					filter: "blur(4px)",
					paddingTop: "0px",
					paddingBottom: "0px",
					borderTopWidth: "0px",
					borderBottomWidth: "0px",
					marginTop: "0px",
					marginBottom: "0px",
				}], { duration: durMs, easing, fill: "forwards" });
			}
			currentAnim.set(el, a);
			let done = false;
			const fin = () => { if (!done) { done = true; resolve(); } };
			a.finished.then(fin, fin);
			setTimeout(fin, durMs + 150);
		});
	}

	/* ---------- button: spinner → check morph → idle ---------- */

	const idleTimers = new WeakMap();

	function ensureBtnIcon(btn) {
		let ic = btn.querySelector(":scope > .zca-btn-ic");
		if (!ic) {
			ic = document.createElement("span");
			ic.className = "zca-btn-ic";
			ic.setAttribute("aria-hidden", "true");
			ic.innerHTML = '<svg viewBox="0 0 16 16" fill="none">'
				+ '<circle class="zca-spin" cx="8" cy="8" r="6" stroke="currentColor" stroke-width="2"'
				+ ' stroke-dasharray="26 12" stroke-linecap="round"/>'
				+ '<path class="zca-check" d="M3.5 8.5L7 12L12.5 5.5" stroke="currentColor" stroke-width="2"'
				+ ' stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="14" stroke-dashoffset="14"/>'
				+ "</svg>";
			btn.prepend(ic);
		}
		return ic;
	}

	function buttonState(btn, state) {
		if (!btn || !["loading", "done", "idle"].includes(state)) return;
		ensureBtnIcon(btn); // reserve the slot in every state so the width never jumps
		btn.dataset.mState = state;
		const t = idleTimers.get(btn);
		if (t) { clearTimeout(t); idleTimers.delete(btn); }
		if (state === "done") {
			idleTimers.set(btn, setTimeout(() => buttonState(btn, "idle"), 1200));
		}
	}

	/** Full local sequence: loading → check morph → back to idle. */
	function spinnerToCheck(btn) {
		return new Promise((resolve) => {
			if (!btn) return resolve();
			buttonState(btn, "loading");
			setTimeout(() => {
				buttonState(btn, "done"); // auto-idles after ~1.2 s
				const t0 = Date.now();
				const iv = setInterval(() => {
					if (btn.dataset.mState === "idle" || Date.now() - t0 > 3000) {
						clearInterval(iv);
						resolve();
					}
				}, 100);
			}, 700);
		});
	}

	/* ---------- toast: drop-in replacement for alert() ---------- */

	let toastStack = null;
	const toastTimers = new WeakMap();

	function closeToast(el, ms) {
		if (!el || el.dataset.zcaClosing) return;
		el.dataset.zcaClosing = "1";
		const t = toastTimers.get(el);
		if (t) clearTimeout(t);
		const remove = () => el.remove();
		const durMs = prefersReduced() ? 100 : (ms ?? dur.base());
		if (WAAPI && !isStatic() && el.isConnected) {
			const a = el.animate(
				[{ opacity: getComputedStyle(el).opacity, transform: computedTransform(el) },
					{ opacity: 0, transform: prefersReduced() ? "none" : "translateY(4px) scale(.98)" }],
				{ duration: durMs, easing: prefersReduced() ? "linear" : ease.in(), fill: "forwards" });
			a.finished.then(remove, remove);
			setTimeout(remove, durMs + 150);
		} else {
			remove();
		}
	}

	function toast(message, opts = {}) {
		markStatic();
		const kind = ["info", "success", "error"].includes(opts.kind) ? opts.kind : "info";
		const timeout = opts.timeout ?? (kind === "error" ? 5000 : 3200);
		if (!toastStack || !toastStack.isConnected) {
			toastStack = document.createElement("div");
			toastStack.className = "zca-toast-stack";
			toastStack.setAttribute("aria-live", "polite");
			document.body.appendChild(toastStack);
		}
		// keep at most 3 visible: retire the oldest beyond the third
		for (const old of Array.from(toastStack.children).slice(2)) closeToast(old, dur.fast());
		const el = document.createElement("div");
		el.className = "zca-toast zca-kind-" + kind;
		el.setAttribute("role", kind === "error" ? "alert" : "status");
		el.textContent = String(message ?? "");
		toastStack.appendChild(el);
		if (WAAPI && !isStatic()) {
			const reducedNow = prefersReduced();
			play(el,
				reducedNow
					? [{ opacity: 0 }, { opacity: 1 }]
					: [{ opacity: 0, transform: "translateY(8px) scale(.98)" }, { opacity: 1, transform: "none" }],
				{ duration: reducedNow ? 100 : dur.base(), easing: reducedNow ? "linear" : ease.out(), fill: "both" });
		}
		el.addEventListener("click", () => closeToast(el), { once: true });
		toastTimers.set(el, setTimeout(() => closeToast(el), timeout));
		return el;
	}

	/* ---------- spin: refresh icon, finishes its turn when stopped ---------- */

	const spinAnims = new WeakMap();

	function spin(iconEl, on) {
		if (!iconEl) return;
		markStatic();
		if (isStatic()) return; // static captures never animate
		if (on && prefersReduced()) return; // reduced motion: no movement
		if (!WAAPI) {
			iconEl.classList.toggle("zca-spinning", !!on);
			return;
		}
		const cur = spinAnims.get(iconEl);
		if (on) {
			if (cur && cur.playState === "running") return; // already spinning
			if (cur) { try { cur.cancel(); } catch {} }
			const a = iconEl.animate(
				[{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
				{ duration: 800, iterations: Infinity, easing: "linear" });
			spinAnims.set(iconEl, a);
			return;
		}
		// stop: finish the current turn with a short ease-out, no residue
		if (!cur) return;
		spinAnims.delete(iconEl);
		let angle = 0;
		try { angle = Math.round((cur.effect.getComputedTiming().progress || 0) * 360); } catch {}
		try { cur.cancel(); } catch {}
		const durMs = prefersReduced() ? 1 : 240;
		const a = iconEl.animate(
			[{ transform: `rotate(${angle}deg)` }, { transform: `rotate(${angle + 120}deg)` }],
			{ duration: durMs, easing: prefersReduced() ? "linear" : ease.out() });
		a.finished.catch(() => {}); // no fill: the transform reverts to none
	}

	/* ---------- export ---------- */

	window.zcaMotion = {
		reduced,
		isStatic,
		tabs,
		setNumber,
		setBar,
		expand,
		stagger,
		dissolve,
		buttonState,
		spinnerToCheck,
		toast,
		spin,
		version: "1.0.0",
	};
})();
