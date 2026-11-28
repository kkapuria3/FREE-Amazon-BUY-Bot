// ==UserScript==
// @name         Amazon-RefreshNoBot (amazon.ca, fast)
// @namespace    local
// @version      v2.7-ca
// @description  Watch an Amazon.ca item on its ?aod=1 page and add it to cart when at or under your cutoff
// @match        https://www.amazon.ca/*
// @match        http://localhost:8000/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @connect      localhost
// @connect      127.0.0.1
// @run-at       document-end
// ==/UserScript==

// v2.3 changes (selectors now taken from the real ?aod=1 panel markup):
// - Prices are read from data-csa-c-price-to-pay (the panel's .a-offscreen spans are empty).
// - Seller name comes from the Add to Cart button's aria-label.
// - Shipping is added to the price (INCLUDE_SHIPPING) so the cutoff means what you pay.
// - After clicking Add to Cart in the panel, the bot reads the panel's own "Added" /
//   "Not added" message. Success goes to the cart, failure goes straight back to the loop.
// - Single page (?aod=1), no fixed sleeps, recovery from the "Sorry - there was a problem" page.
// - The bot never clicks "Place your order". You do that yourself.

"use strict";

//________________________________________________________________________
//  CONFIG
//________________________________________________________________________

const SITE = "https://www.amazon.ca";

// 10-character ASIN from the .ca product URL (/dp/XXXXXXXXXX) and a cutoff in CAD.
const PRODUCT_ARRAY = ["B0HJ6F8L6V"];
const CUTOFF_ARRAY = [710];

// true  = on a match: beep and stop, never click Add to cart
// false = on a match: add to cart, then go to cart / checkout
const TESTMODE = true;

const SKIP_USED = true;          // ignore used / refurbished / collectible offers
const INCLUDE_SHIPPING = true;   // compare (price + shipping) to the cutoff
const ONLY_SELLERS = [];         // e.g. ["Amazon.ca"] to buy only from those sellers; [] = any seller

const POLL_MS = 150;             // how often the page is re-read while it loads
const SETTLE_MS = 900;           // offers unchanged for this long = panel finished loading
const EMPTY_WAIT_MS = 3000;      // nothing found after this long = out of stock, reload
const MAX_WAIT_MS = 8000;        // hard cap per cycle
const REFRESH_MS = 1500;         // pause before the next reload ...
const REFRESH_JITTER_MS = 1500;  // ... plus a random 0..this extra

// ---- Fast mode ----
// Instead of reloading the whole page, re-fetch only the offers panel
// (/gp/product/ajax/aodAjaxMain, ~0.6 s) about once a second and submit the matching
// offer's Add to Cart form directly. Falls back to page reloads if it starts failing.
const FAST_MODE = true;
const FAST_POLL_MS = 1000;       // pause between checks ...
const FAST_JITTER_MS = 400;      // ... plus a random 0..this extra
const FAST_MAX_ERRORS = 3;       // consecutive failed checks before falling back to reloads for 60 s
const FAST_PAGE_REFRESH_MIN = 15; // reload the page now and then to keep it fresh

const ATC_RESULT_TIMEOUT_MS = 5000; // how long to wait for the panel's "Added" / "Not added" message
const RETRY_DELAY_MS = 800;      // pause before going back to the loop after a failure (+ up to 500 ms)
const MAX_BUY_ATTEMPTS = 30;     // stop after this many failed attempts in a row (resets after 10 min)

// ---- Checkout ----
// Place the order automatically (only when TESTMODE is false).
const AUTO_PLACE_ORDER = true;
// Never place an order whose Order Total (incl. tax + shipping) is above this.
// $710 + 13% HST is about $802.30. If the total can't be read, the order is NOT placed.
const MAX_ORDER_TOTAL = 810;
// After this many order attempts the bot stops everywhere until you click "Reset" in the badge.
// Stops it from buying a second console. A failed attempt (sold out at checkout) doesn't count.
const MAX_ORDERS = 1;
const CHECKOUT_WAIT_MS = 15000;  // how long to look for "Place your order" + the total
const PLACE_RESULT_WAIT_MS = 15000; // after clicking, how long to watch for a sold-out message

const DEBUG = true;              // show what the bot found in the badge

//________________________________________________________________________
//  HELPERS
//________________________________________________________________________

const sleep = ms => new Promise(res => setTimeout(res, ms));

// Price containers on the product page (the buy box). Kept broad on purpose.
const BUYBOX_ROOT_SELS = [
    '#corePrice_desktop',
    '#apex_desktop',
    '#corePrice_feature_div',
    '#corePriceDisplay_desktop_feature_div',
    '#price_inside_buybox',
    '#newBuyBoxPrice',
    '#priceblock_ourprice',
    '#priceblock_dealprice'
];

const ATC_SEL = '#add-to-cart-button, #addToCart input[name="submit.add-to-cart"]';
const USED_RE = /used|refurbished|collectible|acceptable|very good|like new/i;

let bought = false;

function parsePrice(text) {
    const m = (text || "").match(/\d[\d,.]*/);
    if (!m) return NaN;
    let s = m[0];
    if (/,\d{2}$/.test(s) && !s.includes(".")) s = s.replace(",", "."); // 709,99 -> 709.99
    else s = s.replace(/,/g, "");                                      // 1,157.05 -> 1157.05
    return parseFloat(s);
}

// Price of one offer (or the buy box). The numeric data attribute is the most reliable
// source: in the offers panel the .a-offscreen spans are empty.
function readPrice(root, btn) {
    const d = root.querySelector("[data-csa-c-price-to-pay]");
    if (d) {
        const p = parseFloat(d.getAttribute("data-csa-c-price-to-pay"));
        if (!isNaN(p)) return p;
    }
    const lab = root.querySelector(".apex-pricetopay-accessibility-label");
    if (lab) {
        const p = parsePrice(lab.textContent);
        if (!isNaN(p)) return p;
    }
    const off = root.querySelector('.a-price:not([data-a-strike="true"]) .a-offscreen');
    if (off) {
        const p = parsePrice(off.textContent);
        if (!isNaN(p)) return p;
    }
    const whole = root.querySelector('.a-price:not([data-a-strike="true"]) .a-price-whole');
    const frac = root.querySelector('.a-price:not([data-a-strike="true"]) .a-price-fraction');
    if (whole) {
        const p = parsePrice(whole.textContent.replace(/\.$/, "") + "." + (frac ? frac.textContent.trim() : "00"));
        if (!isNaN(p)) return p;
    }
    if (btn) {
        const m = (btn.getAttribute("aria-label") || "").match(/price\s*\$?\s*([\d,]+(?:\.\d+)?)/i);
        if (m) return parsePrice(m[1]);
    }
    return NaN;
}

function readShipping(root) {
    const d = root.querySelector("[data-csa-c-shipping-charge]");
    const p = d ? parseFloat(d.getAttribute("data-csa-c-shipping-charge")) : 0;
    return isNaN(p) ? 0 : p;
}

function readSeller(btn) {
    const m = btn && (btn.getAttribute("aria-label") || "").match(/from seller\s+(.+?)\s+and price/i);
    return m ? m[1].trim() : "";
}

// Soft chime: sine tone at low volume with a short fade in/out (no click).
const BEEP_VOLUME = 0.05;   // 0 = silent, 1 = full. Was effectively 1 before.
const BEEP_FREQ = 660;      // Hz; lower = softer-sounding
const BEEP_MS = 250;

function beep() {
    if (BEEP_VOLUME <= 0) return;
    try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const t = ctx.currentTime, d = BEEP_MS / 1000;
        osc.type = "sine";
        osc.frequency.value = BEEP_FREQ;
        gain.gain.setValueAtTime(0, t);
        gain.gain.linearRampToValueAtTime(BEEP_VOLUME, t + 0.02);
        gain.gain.linearRampToValueAtTime(0, t + d);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + d + 0.02);
        osc.onended = () => ctx.close();
    } catch (e) { /* audio may be blocked until the page has been interacted with */ }
}

function setBadge(...lines) {
    let el = document.getElementById("arnb-badge");
    if (!el) {
        el = document.createElement("div");
        el.id = "arnb-badge";
        el.style.cssText = "position:fixed;left:0;bottom:0;max-width:950px;max-height:40vh;overflow:auto;" +
            "padding:8px 12px;background:#000;color:#fff;border:1px solid #fff;font:13px/1.5 monospace;" +
            "z-index:2147483647;white-space:pre-wrap";
        document.body.appendChild(el);
    }
    el.textContent = lines.join("\n");
}

function headerFor(id, cutoff) {
    return "Amazon-Bot v2.7-ca | TESTMODE: " + (TESTMODE ? "Yes" : "No") +
        " | AUTO ORDER: " + (!TESTMODE && AUTO_PLACE_ORDER ? "On (max $" + MAX_ORDER_TOTAL + ")" : "Off") +
        " | ITEM: " + id + " | CUTOFF: $" + cutoff + (INCLUDE_SHIPPING ? " (incl. shipping)" : "");
}

// Inline result of an Add to Cart click inside the offers panel.
function atcResult(el) {
    const failed = el.querySelector('[id^="aod-offer-not-added-to-cart-"]');
    if (failed && !failed.classList.contains("aok-hidden")) return "failed";
    const added = el.querySelector('[id^="aod-offer-added-to-cart-"]');
    if (added && !added.classList.contains("aod-visibility-hidden")) return "added";
    const updated = el.querySelector('[id^="aod-offer-updated-cart-"]');
    if (updated && !updated.classList.contains("aok-hidden")) return "added";
    const viewCart = el.querySelector('[id^="aod-offer-view-cart-"]');
    if (viewCart && !viewCart.classList.contains("aok-hidden")) return "added";
    return null;
}

async function buy(hit, header, id) {
    if (bought) return;
    bought = true;
    beep();
    if (id) GM_setValue("arnb_last_id", id);

    const desc = "$" + hit.total + " (" + hit.where + (hit.seller ? ", " + hit.seller : "") + ")";
    if (TESTMODE) {
        setBadge(header, "PRICE MATCH " + desc,
            "TESTMODE is on: NOT adding to cart. Loop stopped.");
        return;
    }

    setBadge(header, "PRICE MATCH " + desc, "Adding to cart...");
    GM_setValue("arnb_cart_ts", Date.now());

    // Fast mode: post the offer's own Add to Cart form (the page navigates to the result)
    if (hit.form) {
        submitOfferForm(hit.form);
        return;
    }

    hit.button.click();

    // Buy box: a normal form post. The page navigates; the cart / error handlers take over.
    if (!hit.el) {
        setTimeout(() => { location.href = SITE + "/gp/cart/view.html"; }, 1500);
        return;
    }

    // Offers panel: Amazon shows "Added" / "Not added" right next to the offer.
    const t0 = Date.now();
    while (Date.now() - t0 < ATC_RESULT_TIMEOUT_MS) {
        const r = atcResult(hit.el);
        if (r === "added") {
            GM_setValue("arnb_fail_count", 0);
            setBadge(header, "ADDED TO CART " + desc, "Going to the cart...");
            location.href = SITE + "/gp/cart/view.html";
            return;
        }
        if (r === "failed") return retryLoop("the offers panel said 'Not added'");
        await sleep(100);
    }
    // No message seen: let the cart page decide (an empty cart sends us back to the loop).
    location.href = SITE + "/gp/cart/view.html";
}

//________________________________________________________________________
//  CAPTCHA PAGES (local server solves, script submits)
//________________________________________________________________________

function handleCaptcha() {
    const input = document.getElementById("captchacharacters");
    if (!input) return false;

    console.log("CAPTCHA PAGE");
    beep();

    const img = document.querySelector('img[src*="/captcha/"]');
    const m = img && img.src.match(/\/captcha\/([^\/]+)\/([^\/?"]+)/);
    if (!m) {
        console.log("Could not parse captcha image URL");
        return true;
    }

    const CAPTCHA_URL = "http://localhost:8000/url/" + m[1] + "/" + m[2];
    console.log(CAPTCHA_URL);
    GM_xmlhttpRequest({
        method: "POST",
        url: CAPTCHA_URL,
        onload: function (response) {
            console.log(response.response);
            if (response.status === 200) GM_setValue(CAPTCHA_URL, response.response);
        },
        onerror: function () { console.log("Captcha server not reachable"); }
    });

    setTimeout(function () {
        const SOLUTION = GM_getValue(CAPTCHA_URL);
        if (!SOLUTION) return;
        input.value = SOLUTION;
        const submit = document.querySelector('button[type="submit"], input[type="submit"]') ||
            document.getElementsByClassName("a-button-text")[0];
        if (submit) submit.click();
    }, 9000);

    return true;
}

//________________________________________________________________________
//  SCANNING: buy box + pinned offer + every listed offer, all on one page
//________________________________________________________________________

// Add-to-cart input inside one offer. Matched by name/label only, so the bot
// never clicks an unrelated button like "Add to list" or "View cart".
function findOfferAtc(el) {
    const direct = el.querySelector('input[name="submit.addToCart"]');
    if (direct) return direct;
    for (const inp of el.querySelectorAll("input")) {
        const name = inp.getAttribute("name") || "";
        const label = (inp.getAttribute("aria-label") || "") + " " + (inp.getAttribute("title") || "");
        if (/add.?to.?cart/i.test(name) || /add to cart/i.test(label)) return inp;
    }
    return null;
}

function sellerAllowed(seller) {
    if (!ONLY_SELLERS.length) return true;
    return ONLY_SELLERS.some(s => s.toLowerCase() === seller.toLowerCase());
}

// root = the live page (document) or an offers panel fetched in fast mode.
function scanOffers(root = document) {
    const out = [];
    let noButton = 0;
    const fetched = root !== document;

    // 1. Main buy box (server-rendered, available immediately) - live page only
    const atc = fetched ? null : document.querySelector(ATC_SEL);
    for (const sel of fetched ? [] : BUYBOX_ROOT_SELS) {
        const box = document.querySelector(sel);
        if (!box) continue;
        const p = readPrice(box);
        if (isNaN(p)) continue;
        if (atc) {
            out.push({ price: p, total: p, button: atc, where: "buy box", seller: "", used: false, el: null });
        } else {
            noButton++;
        }
        break;
    }

    // 2. Offers panel: pinned offer first, then the list
    root.querySelectorAll("#aod-pinned-offer, #aod-offer").forEach((el, idx) => {
        const btn = findOfferAtc(el);
        const p = readPrice(el, btn);
        if (isNaN(p)) return;
        if (!btn) { noButton++; return; }

        const headingEl = el.querySelector("#aod-offer-heading");
        const cond = headingEl ? headingEl.textContent.trim().replace(/\s+/g, " ") : "";
        const ship = INCLUDE_SHIPPING ? readShipping(el) : 0;
        out.push({
            price: p,
            total: Math.round((p + ship) * 100) / 100,
            button: btn,
            where: el.id === "aod-pinned-offer" ? "pinned offer" : "offer " + idx,
            seller: readSeller(btn),
            used: USED_RE.test(cond),
            cond: cond,
            el: el,
            // Fetched panel: buttons can't be clicked, so keep the offer's Add to Cart form
            form: fetched ? el.querySelector('form.AodAddToCart, form[action*="add-to-cart"]') : null
        });
    });

    out.noButton = noButton;
    return out;
}

function qualifies(o, cutoff) {
    return o.total <= cutoff &&
        !(SKIP_USED && o.used) &&
        (o.where === "buy box" ? !ONLY_SELLERS.length : sellerAllowed(o.seller));
}

//________________________________________________________________________
//  MAIN LOOP FOR A PRODUCT PAGE
//________________________________________________________________________

//________________________________________________________________________
//  FAST MODE: poll the offers panel endpoint, no page reloads
//________________________________________________________________________

class CheckError extends Error {}

async function fetchOffers(id) {
    const t = Date.now();
    const url = SITE + "/gp/product/ajax/aodAjaxMain/ref=auto_load_aod?asin=" + id + "&pc=dp";
    const r = await fetch(url, {
        credentials: "include",
        cache: "no-store",
        headers: { "X-Requested-With": "XMLHttpRequest" }
    });
    if (!r.ok) throw new CheckError("HTTP " + r.status);
    const html = await r.text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    if (doc.getElementById("captchacharacters") || /Type the characters you see/i.test(html)) {
        throw new CheckError("captcha");
    }
    if (!doc.querySelector("#aod-container, #aod-offer-list, #aod-pinned-offer, #aod-message-component, [id^='aod-']")) {
        throw new CheckError("unexpected response (" + html.length + " bytes)");
    }
    return { offers: scanOffers(doc), ms: Date.now() - t };
}

// Re-create the fetched offer's Add to Cart form in this page and submit it,
// exactly as the browser would without JavaScript (fields incl. offer id + CSRF token).
function submitOfferForm(src) {
    const f = document.createElement("form");
    f.method = "post";
    f.action = new URL(src.getAttribute("action"), SITE).href;
    f.style.display = "none";
    for (const inp of src.querySelectorAll("input[name]")) {
        if ((inp.getAttribute("type") || "").toLowerCase() === "submit") continue;
        const h = document.createElement("input");
        h.type = "hidden";
        h.name = inp.getAttribute("name");
        h.value = inp.getAttribute("value") || "";
        if (/\[quantity\]$/.test(h.name) && !h.value) h.value = "1";
        f.appendChild(h);
    }
    const s = document.createElement("input");
    s.type = "hidden";
    s.name = "submit.addToCart";
    s.value = "";
    f.appendChild(s);
    document.body.appendChild(f);
    HTMLFormElement.prototype.submit.call(f);
}

function fastModeOn() {
    if (!FAST_MODE) return false;
    try { return Date.now() > Number(sessionStorage.getItem("arnb_fast_off_until") || 0); }
    catch (e) { return true; }
}

async function fastWatch(id, cutoff) {
    const header = headerFor(id, cutoff) + " | FAST";
    const started = Date.now();
    let n = 0, errors = 0;

    // The page that just loaded already has the buy box + panel: check it once, instantly.
    const first = scanOffers().find(o => qualifies(o, cutoff));
    if (first) return buy(first, header, id);

    while (!bought) {
        if (orderLockActive()) return showLockBadge("Order lock is on.");
        if (Date.now() - started > FAST_PAGE_REFRESH_MIN * 60000) return location.reload();
        n++;
        try {
            const { offers, ms } = await fetchOffers(id);
            errors = 0;
            const hit = offers.find(o => qualifies(o, cutoff));
            if (hit) return buy(hit, header, id);
            if (DEBUG) {
                const newOnes = offers.filter(o => !(SKIP_USED && o.used));
                setBadge(header,
                    "Check #" + n + " (" + ms + " ms): " + offers.length + " offers, " +
                    (newOnes.length ? "lowest eligible $" + Math.min(...newOnes.map(o => o.total)) : "none eligible") +
                    " | cutoff $" + cutoff,
                    ...offers.slice(0, 6).map(o => "  $" + o.total + "  " + o.where +
                        (o.seller ? "  " + o.seller : "") + (o.cond ? "  (" + o.cond + ")" : "")));
            }
        } catch (e) {
            errors++;
            setBadge(header, "Check #" + n + " failed: " + e.message + " (" + errors + "/" + FAST_MAX_ERRORS + ")");
            if (errors >= FAST_MAX_ERRORS) {
                try { sessionStorage.setItem("arnb_fast_off_until", String(Date.now() + 60000)); } catch (_) {}
                setBadge(header, "Fast mode failed " + errors + " times (" + e.message + ").",
                    "Using page reloads for 60 s, then trying fast mode again.");
                await sleep(1500);
                return location.reload();
            }
        }
        await sleep(FAST_POLL_MS + Math.random() * FAST_JITTER_MS);
    }
}

async function watchProduct(id, cutoff) {
    const header = headerFor(id, cutoff);

    // Always work from the ?aod=1 page: it holds the buy box and the offers panel.
    if (!/[?&]aod=/.test(location.search)) {
        location.replace(SITE + "/dp/" + id + "?aod=1");
        return;
    }

    if (fastModeOn()) return fastWatch(id, cutoff);

    const started = Date.now();
    let lastSig = "";
    let lastChange = started;

    while (!bought) {
        const now = Date.now();
        const offers = scanOffers();

        // Act the instant anything qualifies
        const hit = offers.find(o => qualifies(o, cutoff));
        if (hit) return buy(hit, header, id);

        // Has the page stopped changing?
        const sig = offers.map(o => o.where + ":" + o.total).join("|");
        if (sig !== lastSig) { lastSig = sig; lastChange = now; }

        const settled = offers.length > 0 && now - lastChange >= SETTLE_MS;
        const empty = offers.length === 0 && now - started >= EMPTY_WAIT_MS;
        const capped = now - started >= MAX_WAIT_MS;

        if (DEBUG) {
            const lines = offers.slice(0, 8).map(o =>
                "  $" + o.total + "  " + o.where +
                (o.seller ? "  " + o.seller : "") + (o.cond ? "  (" + o.cond + ")" : ""));
            const oos = document.getElementById("unqualifiedBuyBox") ? " | buy box: none (out of stock)" : "";
            setBadge(header,
                "Scanning... offers with a price+button: " + offers.length + oos +
                (offers.noButton ? " | priced but no Add-to-cart button found: " + offers.noButton : ""),
                ...lines);
        }

        if (settled || empty || capped) break;
        await sleep(POLL_MS);
    }
    if (bought) return;

    const wait = REFRESH_MS + Math.random() * REFRESH_JITTER_MS;
    const seen = scanOffers().filter(o => !(SKIP_USED && o.used));
    setBadge(header,
        seen.length ? "Nothing at or under $" + cutoff + ". Lowest seen: $" +
            Math.min(...seen.map(o => o.total)) : "No offers found (out of stock or layout changed).",
        "Reloading in " + (wait / 1000).toFixed(1) + "s");
    await sleep(wait);
    location.reload();
}

//________________________________________________________________________
//  FAILURE RECOVERY, CART, CHECKOUT, DOG PAGES
//________________________________________________________________________

// Which product to go back to after a failed add-to-cart.
function guessProductId() {
    const last = GM_getValue("arnb_last_id", "");
    if (last && PRODUCT_ARRAY.includes(last)) return last;
    const link = document.querySelector('a[href*="/dp/"]');
    const m = link && link.getAttribute("href").match(/\/dp\/([A-Z0-9]{10})/);
    if (m && PRODUCT_ARRAY.includes(m[1])) return m[1];
    return PRODUCT_ARRAY[0];
}

// Add to cart failed or the cart came up empty: go back to the watch loop.
async function retryLoop(reason) {
    const now = Date.now();
    let fails = GM_getValue("arnb_fail_count", 0);
    if (now - GM_getValue("arnb_fail_ts", 0) > 600000) fails = 0; // old failures don't count
    fails++;
    GM_setValue("arnb_fail_count", fails);
    GM_setValue("arnb_fail_ts", now);

    if (fails > MAX_BUY_ATTEMPTS) {
        setBadge("Add to cart failed: " + reason,
            "Stopped after " + MAX_BUY_ATTEMPTS + " failed attempts in a row. Reload to try again.");
        return;
    }
    setBadge("Add to cart failed: " + reason,
        "Attempt " + fails + "/" + MAX_BUY_ATTEMPTS + ". Going back to the watch loop...");
    await sleep(RETRY_DELAY_MS + Math.random() * 500);
    location.href = SITE + "/dp/" + guessProductId() + "?aod=1";
}

// The "Sorry - there was a problem / no longer available from the seller you selected" page
function isAddToCartError() {
    if (/^\/dp\//.test(location.pathname)) return false; // product pages have hidden error text
    const txt = (document.body && (document.body.innerText || document.body.textContent)) || "";
    return /no longer available from the seller you selected/i.test(txt) ||
        /Sorry\s*[–—-]\s*there was a problem/i.test(txt);
}

// The "Added to cart" confirmation page: skip ahead to the cart
function handleAddedConfirmation() {
    if (Date.now() - GM_getValue("arnb_cart_ts", 0) > 120000) return;
    setBadge("Added to cart. Going to the cart...");
    setTimeout(() => { location.href = SITE + "/gp/cart/view.html"; }, 300);
}

async function handleCart() {
    // Only continue automatically if the bot itself just tried to add something.
    const ts = GM_getValue("arnb_cart_ts", 0);
    if (Date.now() - ts > 120000) return;
    if (orderLockActive()) return showLockBadge("Order lock is on.");

    // Poll instead of waiting a fixed time: click the moment the button exists.
    const is503 = () => document.body.innerHTML.includes("ref=cs_503_link");
    let proceed = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 6000) {
        proceed = document.querySelector('input[name="proceedToRetailCheckout"]');
        if (proceed || is503()) break;
        await sleep(100);
    }

    if (proceed) {
        setBadge("Cart has items. Proceeding to checkout...");
        GM_setValue("arnb_cart_ts", 0);
        GM_setValue("arnb_fail_count", 0);
        GM_setValue("arnb_checkout_ts", Date.now());
        proceed.click();
    } else if (is503()) {
        console.log("Amazon 503 cart error. Retrying cart in 2 seconds");
        setTimeout(() => { location.href = SITE + "/gp/cart/view.html"; }, 2000);
    } else if (!/^\/gp\/cart\/view/.test(location.pathname)) {
        // Landed on an add-to-cart result page without a checkout button: check the real cart
        location.href = SITE + "/gp/cart/view.html";
    } else {
        retryLoop("cart is empty");
    }
}

//________________________________________________________________________
//  CHECKOUT: place the order, or go back to the loop if it sold out
//________________________________________________________________________

function pageText() {
    return (document.body && (document.body.innerText || document.body.textContent)) || "";
}

function orderLockActive() {
    return GM_getValue("arnb_orders", 0) >= MAX_ORDERS;
}

function showLockBadge(msg) {
    setBadge(msg,
        "Order attempts: " + GM_getValue("arnb_orders", 0) + "/" + MAX_ORDERS + ". The bot is stopped so it can't buy twice.",
        "Check Your Orders. To start watching again, click Reset.");
    const b = document.createElement("button");
    b.textContent = "Reset order lock and resume";
    b.style.cssText = "margin-top:6px;padding:4px 10px;font:13px monospace;cursor:pointer";
    b.addEventListener("click", () => {
        GM_setValue("arnb_orders", 0);
        GM_setValue("arnb_order_pending_ts", 0);
        location.href = SITE + "/dp/" + guessProductId() + "?aod=1";
    });
    document.getElementById("arnb-badge").appendChild(b);
}

// "Make updates to your items" / "the quantity you requested is no longer available"
function isCheckoutProblem() {
    return /quantity you requested is no longer available|there was a problem with some of the items|make updates to your items|no longer available from the seller|items? (?:is|are) no longer available/i
        .test(pageText());
}

function isOrderConfirmation() {
    return /thankyou/i.test(location.pathname) ||
        // Live amazon.ca (Nov 2026): /gp/buy/thankyou/handlers/display.html, "Order placed, thanks!"
        /order placed,? thank(?:s| you)|thank you,? your order has been placed|your order has been placed/i.test(pageText());
}

function isHidden(el) {
    return !el || el.disabled || !!el.closest(".aok-hidden, .a-hidden, [hidden], [aria-hidden='true']");
}

const PLACE_ORDER_SELS = [
    'input[name="placeYourOrder1"]',
    '#submitOrderButtonId input',
    '#bottomSubmitOrderButtonId input',
    '#placeOrder input',
    '#placeYourOrder input',
    'input[aria-labelledby*="submitOrderButton"]'
];

function findPlaceOrderButton() {
    for (const sel of PLACE_ORDER_SELS) {
        for (const el of document.querySelectorAll(sel)) if (!isHidden(el)) return el;
    }
    // Fallback: anything labelled "Place your order"
    const re = /^\s*place (?:your )?order\s*$/i;
    for (const el of document.querySelectorAll("input[type='submit'], button, .a-button-text")) {
        const label = el.value || el.getAttribute("aria-label") || el.textContent || "";
        if (!re.test(label)) continue;
        const target = el.matches(".a-button-text")
            ? (el.closest(".a-button") && el.closest(".a-button").querySelector("input")) || el.closest("button") || el
            : el;
        if (!isHidden(target)) return target;
    }
    return null;
}

// Order Total incl. tax. Returns NaN if it can't be read (then the order is NOT placed).
function readOrderTotal() {
    // Verified on the live amazon.ca checkout (Nov 2026): each summary line is an
    // .order-summary-grid with a term ("Order Total:") and a definition ("$123.85").
    // Match the row by its label: every row's amount uses the same attributes.
    for (const grid of document.querySelectorAll("#subtotals-marketplace-table .order-summary-grid, .order-summary-grid")) {
        const term = grid.querySelector(".order-summary-line-term");
        const def = grid.querySelector(".order-summary-line-definition");
        if (term && def && /^\s*order total:?\s*$/i.test(term.textContent)) {
            const p = parsePrice(def.textContent);
            if (!isNaN(p)) return p;
        }
    }
    const sels = [
        '#subtotals-marketplace-table .grand-total-price',
        '.grand-total-price',
        '[data-testid*="grand-total"]',
        '.order-summary-grand-total .a-color-price'
    ];
    for (const sel of sels) {
        const el = document.querySelector(sel);
        const p = el ? parsePrice(el.textContent) : NaN;
        if (!isNaN(p)) return p;
    }
    // Fallback: the row that says "Order Total:"
    for (const el of document.querySelectorAll("td, th, span, div, li, dt")) {
        if (el.children.length > 3 || !/^\s*order total:?\s*$/i.test(el.textContent)) continue;
        let row = el.parentElement;
        for (let i = 0; i < 3 && row; i++, row = row.parentElement) {
            const prices = row.textContent.match(/\$\s?[\d,]+\.\d{2}/g);
            if (prices) return parsePrice(prices[prices.length - 1]);
        }
    }
    return NaN;
}

// The order didn't go through (sold out): undo the attempt count and go back to the loop.
function checkoutFailed(reason) {
    if (Date.now() - GM_getValue("arnb_order_pending_ts", 0) < 120000) {
        GM_setValue("arnb_orders", Math.max(0, GM_getValue("arnb_orders", 0) - 1));
        GM_setValue("arnb_order_pending_ts", 0);
    }
    return retryLoop(reason);
}

function handleOrderPlaced() {
    GM_setValue("arnb_order_pending_ts", 0);
    GM_setValue("arnb_checkout_ts", 0);
    if (GM_getValue("arnb_orders", 0) < MAX_ORDERS) GM_setValue("arnb_orders", MAX_ORDERS);
    beep(); setTimeout(beep, 800); setTimeout(beep, 1600);
    showLockBadge("ORDER PLACED. Check your email / Your Orders.");
}

async function handleCheckout() {
    const ours = Date.now() - GM_getValue("arnb_checkout_ts", 0) < 180000;
    if (!ours) {
        setBadge("At checkout, but the bot didn't start this checkout. Doing nothing.");
        return;
    }
    if (isCheckoutProblem()) return checkoutFailed("sold out at checkout");

    const t0 = Date.now();
    let lastTotal = NaN, sawButton = false;
    while (Date.now() - t0 < CHECKOUT_WAIT_MS) {
        if (isOrderConfirmation()) return handleOrderPlaced();
        if (isCheckoutProblem()) return checkoutFailed("sold out at checkout");

        const btn = findPlaceOrderButton();
        const total = readOrderTotal();
        sawButton = sawButton || !!btn;
        lastTotal = total;

        if (btn && !isNaN(total)) {
            if (TESTMODE || !AUTO_PLACE_ORDER) {
                beep();
                setBadge("At checkout. Order total $" + total + ".",
                    "Auto place order is off (TESTMODE or AUTO_PLACE_ORDER). Place it yourself.");
                return;
            }
            if (total > MAX_ORDER_TOTAL) {
                beep();
                setBadge("Order total $" + total + " is above MAX_ORDER_TOTAL $" + MAX_ORDER_TOTAL + ".",
                    "NOT placing the order. Check the cart for extra items.");
                return;
            }
            if (orderLockActive()) return showLockBadge("Order lock is on. Not placing another order.");

            // Count the attempt BEFORE clicking, so a crash or missed confirmation can't cause a second order.
            GM_setValue("arnb_orders", GM_getValue("arnb_orders", 0) + 1);
            GM_setValue("arnb_order_pending_ts", Date.now());
            setBadge("Placing order: total $" + total + "...");
            btn.click();

            // Same-page result (if the page navigates, the next page's handler takes over)
            const t1 = Date.now();
            while (Date.now() - t1 < PLACE_RESULT_WAIT_MS) {
                await sleep(150);
                if (isOrderConfirmation()) return handleOrderPlaced();
                if (isCheckoutProblem()) return checkoutFailed("sold out while placing the order");
            }
            return showLockBadge("Clicked Place your order but saw no confirmation. Check Your Orders.");
        }
        await sleep(100);
    }

    beep();
    setBadge("Checkout: " + (sawButton ? "found Place your order but couldn't read the Order Total" :
        "couldn't find the Place your order button") + ". NOT placing the order.",
        "Place it yourself, or send me this page's HTML so I can fix the selectors. Last total read: " + lastTotal);
}

function isDogPage() {
    const d = document.getElementById("d");
    return !!(d && d.alt && d.alt.includes("Dogs"));
}

function handleDogPage() {
    console.log("Dogs of Amazon");
    const recent = Date.now() - GM_getValue("arnb_cart_ts", 0) < 120000;
    setTimeout(() => {
        if (recent) location.href = SITE + "/gp/cart/view.html";
        else location.reload();
    }, 8000);
}

//________________________________________________________________________
//  LOCALHOST TEST PAGE
//________________________________________________________________________

function localhostTest() {
    beep();
    GM_xmlhttpRequest({
        method: "POST",
        url: "http://localhost:8000/url/dddfleoy/Captcha_lkdgslujsl.jpg",
        onload: function (response) {
            console.log(response.response);
            GM_setValue("TEST_RESPONSE", response.response);
        }
    });
}

//________________________________________________________________________
//  MAIN
//________________________________________________________________________

(function main() {
    try {
        if (location.hostname === "localhost") return localhostTest();
        if (handleCaptcha()) return;
        if (isAddToCartError()) return retryLoop("offer no longer available");
        if (isDogPage()) return handleDogPage();
        if (/^\/gp\/huc\//.test(location.pathname)) return handleAddedConfirmation();
        if (/^\/(gp\/)?cart/.test(location.pathname)) return handleCart();
        if (/^\/(gp\/buy|checkout)/.test(location.pathname)) {
            if (isOrderConfirmation() && Date.now() - GM_getValue("arnb_order_pending_ts", 0) < 600000) return handleOrderPlaced();
            return handleCheckout();
        }

        for (let i = 0; i < PRODUCT_ARRAY.length; i++) {
            if (!location.href.includes(PRODUCT_ARRAY[i])) continue;
            if (orderLockActive()) return showLockBadge("Order lock is on.");
            console.log("Detected Product ID: " + PRODUCT_ARRAY[i] + " | Cutoff: " + CUTOFF_ARRAY[i]);
            watchProduct(PRODUCT_ARRAY[i], CUTOFF_ARRAY[i]);
            break;
        }
    } catch (e) {
        console.error("[RefreshNoBot]", e);
    }
})();