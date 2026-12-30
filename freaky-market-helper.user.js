// ==UserScript==
// @name         Freaky Market Helper
// @namespace    https://www.torn.com/profiles.php?XID=4313844
// @version      1.8.0
// @description  Fill your Torn Item Market and Bazaar listings. Every action is yours: one press, one item. Prices from the cheapest listing, average price, market value or live bazaars (weav3r.dev), with your own formulas and min/max ranges, quantity rules, favourites with Fill All, a session receipt and a dollar bazaar mode. Settings are kept separately for the Item Market and the Bazaar.
// @author       FreakSatsuma [4313844]
// @license      MIT License
// @match        https://www.torn.com/page.php?sid=ItemMarket*
// @match        https://*.torn.com/page.php?sid=ItemMarket*
// @match        https://www.torn.com/bazaar.php*
// @match        https://*.torn.com/bazaar.php*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=torn.com
// @run-at       document-idle
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      weav3r.dev
// ==/UserScript==

/*
 * Freaky Market Helper
 * Copyright (c) 2026 FreakSatsuma [4313844]
 *
 * API key use: a PUBLIC (lowest access level) Torn API key is used only to read item prices from
 * api.torn.com. It is stored in this browser's local storage, never sent anywhere else and never
 * shared. weav3r.dev is only asked for item ids (opt-in price source, see https://weav3r.dev).
 * Actions on the page: the script never clicks for you; it fills boxes one item per press.
 *
 * Based on "Torn Market Filler" by Silmaril [2665762], MIT License. The Bazaar click-to-fill
 * behaviour follows the idea of "Bazaar Auto Price" by tos and Lugburz.
 *
 * MIT License
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software
 * and associated documentation files (the "Software"), to deal in the Software without
 * restriction, including without limitation the rights to use, copy, modify, merge, publish,
 * distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
 * Software is furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all copies or
 * substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
 * BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 * NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
 * DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

(async function() {
    'use strict';

    // One-time carry-over from the previous name: copies saved settings (favourites, formulas,
    // receipt, API key...) to this script's own keys, never overwriting anything already there.
    // The old keys are left untouched in case the original script is still installed.
    try {
        const OLD_PREFIX = 'silmaril-torn-market-filler-';
        const NEW_PREFIX = 'freaky-market-helper-';
        Object.keys(localStorage).forEach(function(key){
            if (key.indexOf(OLD_PREFIX) === 0){
                const target = NEW_PREFIX + key.substring(OLD_PREFIX.length);
                if (localStorage.getItem(target) === null){
                    localStorage.setItem(target, localStorage.getItem(key));
                }
            }
        });
        const oldApiKey = localStorage.getItem('silmaril-torn-bazaar-filler-apikey');
        if (oldApiKey !== null && localStorage.getItem('freaky-market-helper-apikey') === null){
            localStorage.setItem('freaky-market-helper-apikey', oldApiKey);
        }
    } catch (error) {
        // Blocked storage: nothing to carry over.
    }

    // Keep in sync with @version above — it keys the "What's new" popup.
    const SCRIPT_VERSION = "1.8.0";

    const itemUrl = "https://api.torn.com/torn/{itemId}?selections=items&key={apiKey}&comment=MarketFiller";
    const marketUrlV2 = "https://api.torn.com/v2/market?id={itemId}&selections=itemMarket&key={apiKey}&comment=MarketFiller";
    // weav3r.dev aggregates live player-bazaar listings. Public and needs no API key, but it is
    // a third-party host, and a request the Torn page issues itself has to satisfy both Torn's
    // Content-Security-Policy and weav3r's CORS headers — which is why a plain fetch to it never
    // got off the ground. Every weav3r call therefore goes through the userscript manager's
    // cross-origin transport (see requestJson), which runs outside the page and is bound by
    // neither. weav3r is also shared across every consumer at 100 req/min, so responses are
    // cached client-side too.
    const weav3rItemUrl = "https://weav3r.dev/api/marketplace/{itemId}";
    const weav3rAllUrl = "https://weav3r.dev/api/marketplace";

    // Which endpoint a formula's price comes from.
    const SOURCE_ITEM_MARKET = "itemmarket";  // Torn live item market listings (default)
    const SOURCE_MARKET_VALUE = "items";      // Torn market value, i.e. [market]
    const SOURCE_BAZAAR = "bazaar";           // weav3r player bazaars, i.e. [bazaar...]

    // weav3r serves its own cache with a 30-180s TTL, so re-asking sooner than this only burns
    // rate limit. The bulk snapshot covers every item at once and backs [bazaar:avg].
    const WEAV3R_ITEM_TTL_MS = 60 * 1000;
    const WEAV3R_ALL_TTL_MS = 60 * 1000;
    // Listings the crawler has not re-checked recently may already be sold; they are dropped
    // unless that would empty the list, in which case stale data beats no data.
    const WEAV3R_STALE_LISTING_MS = 30 * 60 * 1000;
    // A listing this far below the bazaar average is an outlier, not competition.
    const BAZAAR_SANITY_FLOOR_RATIO = 0.25;
    // How long a single weav3r call may hang before the row gives up and falls back to Torn.
    const WEAV3R_TIMEOUT_MS = 15 * 1000;
    // After weav3r itself is unreachable (network error, timeout, 5xx), further calls fail fast
    // for this long instead of each row waiting out the full timeout during a Fill All run.
    const WEAV3R_FAILURE_TTL_MS = 30 * 1000;
    // A Fill All run hits the same weav3r failure on every row; one notice a minute explains the
    // failed rows without burying the page in toasts.
    const WEAV3R_NOTICE_THROTTLE_MS = 60 * 1000;
    let weav3rItemCache = new Map();
    let weav3rAllCache = null;
    let weav3rFailure = null;
    let lastWeav3rNoticeTs = 0;
    // Bazaar page: the price a click on a price box fills in. Bazaars are priced against other
    // bazaars, so the default reads weav3r's bazaar listings rather than the item market.
    const isBazaarPage = /\/bazaar\.php/i.test(window.location.pathname);
    // Dollar bazaar mode: every bazaar fill lists at $1, with no price lookup. A toggle on the
    // Fill All bar switches it; it is remembered between visits.
    const DOLLAR_BAZAAR_KEY = "freaky-market-helper-dollar-bazaar";
    let dollarBazaar = isBazaarPage && localStorage.getItem(DOLLAR_BAZAAR_KEY) === '1';
    // Browsing a bazaar: one-column list, and the item pictures in it. Both on until turned off.
    const SHOP_LIST_KEY = "freaky-market-helper-shop-list";
    const SHOP_IMAGES_KEY = "freaky-market-helper-shop-images";
    let shopListOn = localStorage.getItem(SHOP_LIST_KEY) !== '0';
    let shopImagesOn = localStorage.getItem(SHOP_IMAGES_KEY) !== '0';
    let bazaarDeltaRaw = localStorage.getItem("freaky-market-helper-bazaar-delta") ?? '-5[bazaar]';
    let priceDeltaRaw = localStorage.getItem("freaky-market-helper-price-delta") ?? localStorage.getItem("silmaril-torn-bazaar-filler-price-delta") ?? '-1[0]';
    // How many units to list per item: "max" (all of them), "max-N" (keep N back), a fixed
    // number, or "skip"/"0" to never list. Defaults to "max" — the behaviour before this existed.
    // Each page keeps its own preferences: quantity, category overrides, favourites, exclusions
    // and the receipt. The Item Market uses the original keys, so existing settings carry over.
    // A bazaar quantity that has never been saved starts from the Item Market value, and is
    // independent from the first Save on.
    const QUANTITY_KEY_MARKET = "freaky-market-helper-quantity-mode";
    const QUANTITY_KEY_BAZAAR = "freaky-market-helper-bazaar-quantity-mode";
    let quantityModeRaw = (isBazaarPage
        ? (localStorage.getItem(QUANTITY_KEY_BAZAAR) ?? localStorage.getItem(QUANTITY_KEY_MARKET))
        : localStorage.getItem(QUANTITY_KEY_MARKET)) ?? 'max';
    // Rounding of the final listed price: 0 leaves it exact, otherwise the price is rounded to
    // a multiple of that step ($10, $100, $1,000): the nearest one, always down, or always up.
    // Kept per page like the rest.
    const ROUNDING_KEY_MARKET = "freaky-market-helper-rounding";
    const ROUNDING_KEY_BAZAAR = "freaky-market-helper-bazaar-rounding";
    const ROUNDING_DIR_KEY_MARKET = "freaky-market-helper-rounding-dir";
    const ROUNDING_DIR_KEY_BAZAAR = "freaky-market-helper-bazaar-rounding-dir";
    const ROUNDING_STEPS = [0, 10, 100, 1000];
    const ROUNDING_DIRS = ['nearest', 'down', 'up'];
    function readRoundingDir(key){
        let value = localStorage.getItem(key);
        return ROUNDING_DIRS.indexOf(value) !== -1 ? value : 'nearest';
    }
    function readRounding(key){
        let value = parseInt(localStorage.getItem(key) ?? '0', 10);
        return ROUNDING_STEPS.indexOf(value) !== -1 ? value : 0;
    }
    let roundingStep = readRounding(isBazaarPage ? ROUNDING_KEY_BAZAAR : ROUNDING_KEY_MARKET);
    let roundingDir = readRoundingDir(isBazaarPage ? ROUNDING_DIR_KEY_BAZAAR : ROUNDING_DIR_KEY_MARKET);
    let apiKey = localStorage.getItem("freaky-market-helper-apikey") ?? '###PDA-APIKEY###';
    try {
        GM_registerMenuCommand('Open Settings', openSettingsModal);
        GM_registerMenuCommand("What's new", function(){ openChangelogModal(CHANGELOG); });
    } catch (error) {
        console.warn('[FreakyMarketHelper] Tampermonkey not detected!');
    }

    // One line-icon set (16px, 1.5 stroke, currentColor) for the whole interface.
    const ICON_PATHS = {
        star: '<polygon points="12 3 14.8 8.7 21 9.6 16.5 14 17.6 20.2 12 17.2 6.4 20.2 7.5 14 3 9.6 9.2 8.7"/>',
        ban: '<circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/>',
        grip: '<circle cx="9" cy="6" r="1.4"/><circle cx="15" cy="6" r="1.4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/><circle cx="9" cy="18" r="1.4"/><circle cx="15" cy="18" r="1.4"/>',
        chevron: '<path d="M6 9l6 6 6-6"/>',
        settings: '<path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>',
        quick: '<path d="M13 3L5 13.5h6L10 21l8-10.5h-6z"/>',
        receipt: '<path d="M6 3h12v18l-2.4-1.6L13.2 21 12 19.9 10.8 21l-2.4-1.6L6 21z"/><path d="M9 8h6M9 12h6"/>',
        select: '<path d="M4 7l2 2 3.5-3.5M4 17l2 2 3.5-3.5"/><path d="M13 7.5h7M13 17.5h7"/>',
        refresh: '<path d="M20 11a8 8 0 0 0-14.3-4M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.3 4M20 20v-4h-4"/>',
        dollar: '<circle cx="12" cy="12" r="8.5"/><path d="M14.6 9.4c-.4-.9-1.3-1.4-2.6-1.4-1.5 0-2.6.8-2.6 2s1 1.6 2.6 2 2.6.8 2.6 2-1.1 2-2.6 2c-1.3 0-2.2-.5-2.6-1.4M12 6.5V8M12 16v1.5"/>',
        x: '<path d="M6 6l12 12M18 6L6 18"/>',
        list: '<path d="M4 6h16M4 12h16M4 18h16"/>',
        image: '<rect x="3.5" y="5" width="17" height="14" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="M4 17l5-4 3 2.5 4-4 4.5 4"/>',
        check: '<circle cx="12" cy="12" r="8.5"/><path d="M8.5 12.2l2.4 2.4 4.6-5"/>'
    };
    function svgIcon(name){
        return '<svg class="tmf-icon' + (name === 'grip' ? ' tmf-icon--dots' : '') + '" viewBox="0 0 24 24" aria-hidden="true">' + ICON_PATHS[name] + '</svg>';
    }

    // Use the manager's GM_addStyle when it exists; Torn PDA has none, so fall back to a <style>.
    // (A differently named local avoids shadowing the granted function.)
    const addStyle = (typeof GM_addStyle === 'function') ? GM_addStyle : function (s) {
        let style = document.createElement("style");
        style.type = "text/css";
        style.innerHTML = s;
        document.head.appendChild(style);
    };
    addStyle(`
:root{--tmf-deep:#141415;--tmf-bg:#19191b;--tmf-bg2:#232325;--tmf-line:rgba(237,237,237,.1);--tmf-text:#ededed;--tmf-dim:#a1a1a6;--tmf-mute:#85858b;--tmf-accent:#4cc38a;--tmf-accent-d:#2f8f62;--tmf-warn:#e0a63e;--tmf-bad:#e5484d;--tmf-radius:8px;--tmf-ease:cubic-bezier(.22,1,.36,1);--tmf-sans:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--tmf-mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace}
#item-market-root [class^=addListingWrapper___] [class^=panels___] [class^=priceInputWrapper___]>.input-money-group>.input-money,#item-market-root [class^=viewListingWrapper___] [class^=priceInputWrapper___]>.input-money-group>.input-money{font-size:smaller!important;border-bottom-left-radius:0!important;border-top-left-radius:0!important}
.tmf-icon{width:16px;height:16px;flex:0 0 auto;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;display:block}
.tmf-icon--dots{fill:currentColor;stroke:none}

/* Row buttons: Fill / Update / Clear. Solid colours, so they read on Torn's light and dark rows */
.fmh-button.input-money-symbol{display:inline-flex!important;align-items:center;justify-content:center;width:auto!important;min-width:48px;padding:0!important;background:none!important;border:0!important}
.fmh-button .fmh-btn{all:unset;box-sizing:border-box;cursor:pointer;min-width:48px;padding:0 12px;height:100%;min-height:28px;display:flex;align-items:center;justify-content:center;font:500 12px/16px var(--tmf-sans);color:#fff;background:#23744f;border-radius:6px 0 0 6px;transition:background-color .15s var(--tmf-ease),transform .15s var(--tmf-ease)}
.fmh-button .fmh-btn:hover{background:#1c6041}
.fmh-button .fmh-btn:active{transform:scale(.97)}
.fmh-button .fmh-btn:focus-visible{outline:2px solid var(--tmf-accent);outline-offset:2px}
.fmh-button.fmh-inline{display:inline-flex!important;vertical-align:middle;align-items:center;margin:0 8px;height:28px;width:auto!important;position:static}
.fmh-button.fmh-inline .fmh-btn{border-radius:6px;min-height:28px;height:28px}
.fmh-button[data-action-flag=clear] .fmh-btn{background:#55555b}
.fmh-button[data-action-flag=clear] .fmh-btn:hover{background:#45454a}
.fmh-button.tmf-npc .fmh-btn{background-color:#8a5a00!important}
input.tmf-npc{outline:2px solid var(--tmf-warn)!important;outline-offset:-2px}


/* Bazaar browsing as a list. Torn's own elements stay in place and keep their behaviour; only
   their layout changes. Each group of items keeps its height, so Torn's scrolling still adds up. */
.fmh-shop-head{position:sticky;top:0;z-index:6;display:flex;align-items:center;gap:10px;box-sizing:border-box;height:26px;padding:0 140px 0 8px;background:var(--tmf-bg2);color:var(--tmf-dim);font:500 12px/16px var(--tmf-sans)}
.fmh-shop-head span{flex:0 0 130px;text-align:right}
.fmh-shop-head span:first-child{flex:1 1 0;text-align:left}
.fmh-shop-head span:last-child{flex-basis:88px}
[data-fmh-group]{display:flex!important;flex-direction:column!important;flex-wrap:nowrap!important;width:100%!important;height:auto!important;padding:0!important;margin:0!important}
[data-fmh-item]{position:relative!important;float:none!important;box-sizing:border-box!important;display:flex!important;align-items:center!important;gap:10px;flex:0 0 var(--fmh-h)!important;height:var(--fmh-h)!important;min-height:0!important;width:100%!important;max-width:none!important;margin:0!important;padding:0 0 0 8px!important;border:0!important;border-bottom:1px solid rgba(128,128,128,.22)!important;overflow:hidden!important;font-size:12px}
[data-fmh-item]:hover{background:rgba(128,128,128,.14)!important}
[data-fmh-item][data-fmh-item=buy],[data-fmh-item][data-fmh-item=confirm]{background:rgba(76,195,138,.16)!important}
[data-fmh-item] [data-fmh=flat]{display:contents!important}
[data-fmh-item] [data-fmh=hide]{display:none!important}
[data-fmh-item] [data-fmh=leaf],[data-fmh-item] [data-fmh-part]{position:static!important;float:none!important;transform:none!important;box-sizing:border-box!important;width:auto!important;min-width:0!important;max-width:none!important;height:auto!important;min-height:0!important;margin:0!important;padding:0!important;white-space:nowrap!important;line-height:16px!important;flex:0 0 auto!important;order:5;opacity:1!important}
[data-fmh-item]:not([data-fmh-item=confirm]) [data-fmh-part],[data-fmh-item] [data-fmh=leaf]{visibility:visible!important;pointer-events:auto!important}
[data-fmh-item] [data-fmh-part=pic]{order:0;width:52px!important;height:calc(var(--fmh-h) - 5px)!important;object-fit:contain}
[data-fmh-item=idle] [data-fmh=leaf]:not([class*=controlPanelButton]){order:2}
[data-fmh-pictures=off] [data-fmh-part=pic]{display:none!important}
[data-fmh-item] [data-fmh-part=name]{order:1;flex:1 1 0!important;overflow:hidden!important;text-overflow:ellipsis;text-align:left!important}
[data-fmh-item] [data-fmh-part=price]{order:3;width:130px!important;text-align:right!important}
[data-fmh-item] [data-fmh-part=amount]{order:4;width:88px!important;text-align:right!important}
[data-fmh-item] [data-fmh-part=input]{order:6;width:64px!important;height:calc(var(--fmh-h) - 5px)!important;text-align:center!important}
[data-fmh-item] [data-fmh-part=close]{order:7}
[data-fmh-item] [data-fmh-part=act],[data-fmh-spot]::after{all:unset;box-sizing:border-box!important;order:9;flex:0 0 96px!important;width:96px!important;height:100%!important;display:flex!important;align-items:center;justify-content:center;cursor:pointer;font:500 12px/16px var(--tmf-sans)!important;color:#fff!important;background:#237a52!important}
[data-fmh-spot]::after{content:"Buy"}
[data-fmh-item] [data-fmh-part=act]{margin-left:auto!important}
[data-fmh-item] [data-fmh-part=act]>*{display:none!important}
[data-fmh-item] [data-fmh-part=act]{font-size:0!important}
[data-fmh-item] [data-fmh-part=act]::after{content:attr(data-fmh-label);font:500 12px/16px var(--tmf-sans)}
[data-fmh-item] [data-fmh-part=act]:hover{background:#1c6041!important}
[data-fmh-item] [data-fmh-part=act]:focus-visible{outline:2px solid var(--tmf-accent)!important;outline-offset:-2px}
[data-fmh-item] [data-fmh-part=act]:disabled{opacity:.5!important;cursor:default}
/* Yes spends the money: another colour, and it appears a moment late so a double-click on Buy cannot press it */
[data-fmh-item=confirm] [data-fmh-part=act]{background:#a35f00!important;visibility:visible;pointer-events:auto;animation:fmh-arm .35s}
[data-fmh-item=confirm] [data-fmh-part=act]:hover{background:#854d00!important}
[data-fmh-item=done] [data-fmh-part=act]{background:#55555b!important}
@keyframes fmh-arm{0%,99%{visibility:hidden;pointer-events:none}}
[data-fmh-item][data-fmh-item=other]{overflow:visible!important;z-index:5;padding:0!important}
[data-fmh-item=other]>*{min-height:78px!important;flex:1 1 auto;align-self:flex-start;background-color:#444;color:#ddd}
[data-fmh-item=confirm] [data-fmh=flat],[data-fmh-item=done] [data-fmh=flat]{font-size:0!important}
[data-fmh-item] [data-fmh-part=no],[data-fmh-item] [data-fmh-part=close]{font-size:12px!important;padding:0 6px!important;cursor:pointer}
[data-fmh-item] [data-fmh=leaf][class*=controlPanelButton]{width:24px!important;height:20px!important}
[data-fmh-msg]::before{content:attr(data-fmh-msg);order:1;flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[data-fmh-item=done]::before{color:#5fae2e;font-weight:700}

/* Favourite star */
.tmf-fav{cursor:pointer;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;color:var(--tmf-mute);align-self:center;user-select:none;-webkit-user-select:none;transition:color .15s var(--tmf-ease)}
.tmf-fav .tmf-icon{width:18px;height:18px}
.tmf-fav:hover{color:var(--tmf-text)}
.tmf-fav.tmf-fav--on{color:var(--tmf-accent)}
.tmf-fav.tmf-fav--on .tmf-icon{fill:currentColor}
.tmf-fav.tmf-fav--off{color:var(--tmf-bad)}

/* Select box */
.tmf-select{cursor:pointer;flex:0 0 auto;display:inline-flex;vertical-align:middle;align-items:center;justify-content:center;box-sizing:border-box;width:20px;height:20px;margin:0 8px 0 4px;align-self:center;border:1.5px solid var(--tmf-mute);border-radius:5px;background:transparent;color:transparent;font-size:12px;font-weight:600;line-height:1;user-select:none;-webkit-user-select:none;transition:background-color .15s var(--tmf-ease),border-color .15s var(--tmf-ease),color .15s var(--tmf-ease)}
.tmf-select::after{content:"\\2713"}
.tmf-select:hover{border-color:var(--tmf-accent)}
.tmf-select.tmf-select--on{background:var(--tmf-accent);border-color:var(--tmf-accent);color:#08170f}
.tmf-bz-details>.tmf-select{margin:0 4px 0 16px}
.tmf-bz-details>.fmh-inline{margin:0 0 0 8px}
.tmf-bz-controls{display:flex;flex:0 0 100%;width:100%;align-items:center;gap:4px;margin-top:4px}
.tmf-bz-controls .fmh-inline{margin:0}
.tmf-bz-controls .tmf-select{margin:0 4px 0 0}
.tmf-bz-row .name-wrap:has(.tmf-bz-controls){flex-wrap:wrap}

/* Manage rows on a phone: the Update button becomes an icon so the name and Torn's own controls fit */
@media (max-width:600px){
.tmf-mg-row [class*=desc___],.tmf-mg-row .name-wrap{flex:1 1 0!important;min-width:0!important}
.tmf-mg-row [class*=desc___]>*:not(.fmh-button):not(.tmf-fav){min-width:0}
.tmf-mg-row [class*=desc___],.tmf-mg-row .name-wrap,.tmf-mg-row [class*=desc___] :is(b,span,p):not([class*=tmf-]):not(.fmh-button){font-size:12px!important;line-height:14px!important}
.tmf-mg-row .fmh-button.fmh-inline{flex:0 0 28px;width:28px!important;min-width:28px;margin:0 0 0 auto}
.tmf-mg-row .fmh-button.fmh-inline .fmh-btn{width:28px;min-width:28px;padding:0;font-size:0;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23fff' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 11a8 8 0 0 0-14.3-4M4 4v4h4'/%3E%3Cpath d='M4 13a8 8 0 0 0 14.3 4M20 20v-4h-4'/%3E%3C/svg%3E")!important;background-repeat:no-repeat!important;background-position:center!important;background-size:16px 16px!important}
.tmf-mg-row .tmf-fav{flex:0 0 24px;margin:0!important}
}

/* Panel */
.tmf-fillall-bar{position:fixed;bottom:112px;right:16px;width:224px;max-height:calc(100vh - 120px);max-height:calc(100dvh - 120px);display:flex;flex-direction:column;box-sizing:border-box;background:var(--tmf-bg);border:1px solid var(--tmf-line);border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.4);z-index:999999;touch-action:none;overflow:hidden;font-family:var(--tmf-sans);transition:border-color .2s var(--tmf-ease)}
.tmf-fillall-head{display:flex;flex:0 0 auto;align-items:center;gap:8px;height:40px;padding:0 8px 0 12px;cursor:pointer;color:var(--tmf-text);font:500 13px/16px var(--tmf-sans);user-select:none;-webkit-user-select:none}
.tmf-fillall-title{flex:1 1 auto;white-space:nowrap}
.tmf-fillall-chev{flex:0 0 auto;display:flex;color:var(--tmf-mute);transition:transform .2s var(--tmf-ease)}
.tmf-fillall-grip{cursor:grab;display:flex;color:var(--tmf-mute);user-select:none;-webkit-user-select:none}
.tmf-fillall-bar--dragging{cursor:grabbing;opacity:.92}
.tmf-fillall-bar--dragging .tmf-fillall-grip{cursor:grabbing}
.tmf-fillall-bubble{display:none}
/* Collapsed: a coin with a ridged edge; against a side of the screen it becomes half a coin */
.tmf-fillall-bar--min{width:56px;height:56px;border-radius:28px;cursor:pointer;box-shadow:0 4px 12px rgba(0,0,0,.4)}
.tmf-fillall-bar--min .tmf-fillall-body,.tmf-fillall-bar--min .tmf-fillall-head>:not(.tmf-fillall-bubble){display:none!important}
.tmf-fillall-bar--min .tmf-fillall-head{height:100%;padding:0;gap:0;justify-content:center}
.tmf-fillall-bar--min .tmf-fillall-bubble{display:block;position:absolute;top:0;left:0;width:54px;height:54px}
.tmf-fillall-bubble svg{display:block;fill:none}
.tmf-coin-edge{stroke:var(--tmf-accent);stroke-width:3.5;stroke-dasharray:.33 .67;transform-origin:center;transition:transform .5s var(--tmf-ease)}
.tmf-coin-rim{stroke:rgba(237,237,237,.16)}
.tmf-fillall-bubble text{fill:var(--tmf-text);font:700 20px var(--tmf-sans);text-anchor:middle}
.tmf-fillall-bar--min:hover .tmf-coin-edge,.tmf-fillall-bar--min:active .tmf-coin-edge,.tmf-fillall-bar--dragging .tmf-coin-edge{transform:rotate(60deg)}
@media (prefers-reduced-motion:reduce){.tmf-coin-edge{transform:none!important}}
.tmf-fillall-bar--dock-left,.tmf-fillall-bar--dock-right{width:30px;height:56px}
.tmf-fillall-bar--dock-left{border-left:0;border-radius:0 28px 28px 0}
.tmf-fillall-bar--dock-right{border-right:0;border-radius:28px 0 0 28px}
.tmf-fillall-bar--dock-left .tmf-fillall-bubble{left:auto;right:0}
.tmf-fillall-bar--dock-left .tmf-fillall-bubble text{font-size:17px;transform:translateX(9px)}
.tmf-fillall-bar--dock-right .tmf-fillall-bubble text{font-size:17px;transform:translateX(-9px)}
.tmf-fillall-bar--run{border-color:var(--tmf-accent)}
.tmf-fillall-body{display:flex;flex-direction:column;gap:4px;padding:8px;border-top:1px solid var(--tmf-line);min-height:0;overflow-y:auto;overscroll-behavior:contain;touch-action:pan-y}
.tmf-fillall-body>*{flex-shrink:0}
.tmf-fillall-btn{all:unset;box-sizing:border-box;cursor:pointer;display:block;width:100%;height:36px;line-height:36px;margin-bottom:4px;text-align:center;border-radius:8px;font:500 13px/36px var(--tmf-sans);color:var(--tmf-deep)!important;background:var(--tmf-text);transition:background-color .15s var(--tmf-ease),transform .15s var(--tmf-ease)}
.tmf-fillall-btn:hover{background:#fff}
.tmf-fillall-btn:active{transform:scale(.98)}
.tmf-fillall-btn:focus-visible{outline:2px solid var(--tmf-accent);outline-offset:2px}
.tmf-fillall-cog,.tmf-fillall-report,.tmf-fillall-dollar,.tmf-quick-toggle{cursor:pointer;display:flex;align-items:center;gap:8px;height:36px;padding:0 8px;border-radius:8px;background:transparent;color:var(--tmf-dim);font:400 13px/16px var(--tmf-sans);user-select:none;-webkit-user-select:none;transition:background-color .15s var(--tmf-ease),color .15s var(--tmf-ease)}
.tmf-fillall-cog:hover,.tmf-fillall-report:hover,.tmf-fillall-dollar:hover,.tmf-quick-toggle:hover{background:var(--tmf-bg2);color:var(--tmf-text)}
.tmf-fillall-cog .tmf-icon,.tmf-fillall-report .tmf-icon,.tmf-fillall-dollar .tmf-icon,.tmf-quick-toggle .tmf-icon{color:var(--tmf-mute)}
.tmf-fillall-report .tmf-report-label,.tmf-fillall-cog .tmf-cog-label,.tmf-fillall-dollar .tmf-dollar-label{flex:1 1 auto}
.tmf-fillall-dollar.tmf-fillall-dollar--on{background:rgba(224,166,62,.14);color:var(--tmf-warn)}
.tmf-fillall-dollar.tmf-fillall-dollar--on .tmf-icon{color:var(--tmf-warn)}
.tmf-shop-state{color:var(--tmf-mute);font-size:12px}
.tmf-shop-toggle[aria-checked=true] .tmf-shop-state{color:var(--tmf-accent)}
.tmf-shop-toggle:focus-visible{outline:2px solid var(--tmf-accent);outline-offset:-2px}
.tmf-fillall-report.tmf-step-stop,.tmf-fillall-bar--run .tmf-fillall-cog{display:none}
.tmf-fillall-bar--run .tmf-fillall-report.tmf-step-stop{display:flex}
.tmf-report-count:empty{display:none}
.tmf-report-count{color:var(--tmf-mute);font:12px/16px var(--tmf-mono);font-variant-numeric:tabular-nums}
.tmf-quick-toggle .tmf-quick-label{flex:1 1 auto}
.tmf-quick-toggle .tmf-quick-arrow{display:flex;color:var(--tmf-mute);transition:transform .2s var(--tmf-ease)}
.tmf-quick--open .tmf-quick-arrow{transform:rotate(180deg)}
.tmf-quick-panel{display:none;flex-direction:column;gap:4px;padding:12px;border-radius:8px;background:var(--tmf-deep);border:1px solid var(--tmf-line)}
.tmf-quick--open .tmf-quick-panel{display:flex}
.tmf-quick-panel label{color:var(--tmf-dim);font:400 12px/16px var(--tmf-sans);margin-top:8px}
.tmf-quick-panel label:first-child{margin-top:0}
.tmf-quick-panel input[type=text],.tmf-quick-panel select{width:100%;box-sizing:border-box;height:32px;padding:0 8px;border-radius:8px;border:1px solid var(--tmf-line);background:var(--tmf-bg);color:var(--tmf-text);font:13px/16px var(--tmf-sans)}
.tmf-quick-panel input[type=text]{font-family:var(--tmf-mono);font-size:12px}
.tmf-quick-panel input[type=text]:focus,.tmf-quick-panel select:focus{outline:2px solid rgba(76,195,138,.5);outline-offset:1px;border-color:var(--tmf-accent)}
.tmf-quick-panel input.tmf-quick-bad{border-color:var(--tmf-bad)}
.tmf-quick-row{display:flex;gap:4px}
.tmf-quick-row>input,.tmf-quick-row>select{flex:1 1 auto;min-width:0}
.tmf-quick-btn{cursor:pointer;flex:0 0 auto;height:32px;padding:0 12px;border-radius:8px;border:1px solid var(--tmf-line);background:var(--tmf-bg2);color:var(--tmf-text);font:500 12px/16px var(--tmf-sans);transition:background-color .15s var(--tmf-ease)}
.tmf-quick-btn:hover:not(:disabled){background:#2c2c2f}
.tmf-quick-btn:disabled{opacity:.4;cursor:default}
.tmf-quick-del{display:flex;align-items:center;justify-content:center;width:32px;padding:0}
.tmf-quick-btn.tmf-quick-save{background:var(--tmf-text);border-color:transparent;color:var(--tmf-deep)}
.tmf-quick-btn.tmf-quick-save:hover:not(:disabled){background:#fff}
.tmf-quick-note{font:12px/16px var(--tmf-sans);color:var(--tmf-mute);min-height:16px}
.tmf-quick-note.tmf-bad{color:var(--tmf-bad)}
.tmf-quick-note.tmf-ok{color:var(--tmf-accent)}
.tmf-quick-panel label.tmf-quick-check{display:flex;align-items:flex-start;gap:8px;margin-top:12px;color:var(--tmf-text);font:400 13px/16px var(--tmf-sans);cursor:pointer}
.tmf-quick-panel label.tmf-quick-check input{width:auto;margin:0;accent-color:var(--tmf-accent)}
.tmf-autofill-dot{display:none;width:8px;height:8px;border-radius:50%;background:var(--tmf-accent)}
.tmf-fillall-bar--active .tmf-autofill-dot{display:inline-block}
.tmf-fillall-bar--active{border-color:rgba(76,195,138,.5)}
.tmf-viewport-border{display:none;position:fixed;inset:0;border:2px solid rgba(76,195,138,.6);pointer-events:none;z-index:999998}
.tmf-viewport-border--active{display:block}
.tmf-toast{position:fixed;pointer-events:none;top:8px;right:16px;max-width:min(480px,calc(100vw - 32px));box-sizing:border-box;background:var(--tmf-bg2);color:var(--tmf-text);padding:12px 16px;border-radius:8px;border:1px solid var(--tmf-line);font:13px/20px var(--tmf-sans);box-shadow:0 8px 24px rgba(0,0,0,.4);z-index:1000000;opacity:0;visibility:hidden;transform:translateY(8px);transition:opacity .2s var(--tmf-ease),visibility .2s,transform .2s var(--tmf-ease)}
.tmf-toast--visible{opacity:1;visibility:visible;transform:none}
`);

    addStyle(`
.tmf-modal-overlay{display:none;position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:2147483000;justify-content:center;align-items:flex-start;overflow:auto;padding:24px 12px;box-sizing:border-box}
.tmf-modal-overlay--open{display:flex}
.tmf-modal{background:var(--tmf-bg);color:var(--tmf-text);width:100%;max-width:480px;max-height:calc(100vh - 48px);max-height:calc(100dvh - 48px);overflow:auto;border:1px solid var(--tmf-line);border-radius:16px;box-shadow:0 16px 48px rgba(0,0,0,.5);padding:20px;box-sizing:border-box;font:400 13px/20px var(--tmf-sans)}
.tmf-modal h3{margin:0 0 4px;font:500 16px/24px var(--tmf-sans);display:flex;justify-content:space-between;align-items:center;color:var(--tmf-text)}
.tmf-modal-sub{margin:0 0 8px;color:var(--tmf-mute);font-size:12px;line-height:16px}
.tmf-modal-close:not(button){cursor:pointer;display:flex;align-items:center;justify-content:center;width:32px;height:32px;margin-right:-8px;border-radius:8px;color:var(--tmf-mute);transition:background-color .15s var(--tmf-ease),color .15s var(--tmf-ease)}
.tmf-modal-close:not(button):hover{background:var(--tmf-bg2);color:var(--tmf-text)}
.tmf-modal-section{margin-top:20px;padding-top:20px;border-top:1px solid var(--tmf-line)}
.tmf-modal-section:first-of-type{border-top:0;padding-top:0;margin-top:12px}
.tmf-modal-section>h4{margin:0 0 12px;font:500 14px/20px var(--tmf-sans);color:var(--tmf-text)}
.tmf-modal label{display:block;margin:12px 0 4px;font:500 13px/20px var(--tmf-sans);color:var(--tmf-text)}
.tmf-modal input[type=text],.tmf-modal input[type=password]{width:100%;box-sizing:border-box;height:36px;padding:0 12px;border-radius:8px;border:1px solid var(--tmf-line);background:var(--tmf-deep);color:var(--tmf-text);font:13px/16px var(--tmf-mono);transition:border-color .15s var(--tmf-ease)}
.tmf-modal select.tmf-modal-round,.tmf-modal select.tmf-modal-round-dir{width:100%;box-sizing:border-box;height:36px;padding:0 12px;border-radius:8px;border:1px solid var(--tmf-line);background:var(--tmf-deep);color:var(--tmf-text);font:13px/16px var(--tmf-sans)}
.tmf-modal select.tmf-modal-round:focus,.tmf-modal select.tmf-modal-round-dir:focus,.tmf-modal input[type=text]:focus,.tmf-modal input[type=password]:focus{outline:2px solid rgba(76,195,138,.5);outline-offset:1px;border-color:var(--tmf-accent)}
.tmf-chips{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 12px}
.tmf-chip{cursor:pointer;border:1px solid var(--tmf-line);background:transparent;color:var(--tmf-dim);border-radius:6px;padding:4px 8px;font:400 12px/16px var(--tmf-sans);transition:background-color .15s var(--tmf-ease),color .15s var(--tmf-ease)}
.tmf-chip:hover{background:var(--tmf-bg2);color:var(--tmf-text)}
.tmf-modal-live{min-height:16px;margin-top:4px;font-size:12px;line-height:16px;color:var(--tmf-mute)}
.tmf-modal-live.tmf-ok{color:var(--tmf-accent)}
.tmf-modal-live.tmf-bad{color:var(--tmf-bad)}
.tmf-modal-key{position:relative;display:flex;align-items:center}
.tmf-modal-key input[type=text],.tmf-modal-key input[type=password]{padding-right:56px}
.tmf-modal-key-reveal{position:absolute;right:8px;cursor:pointer;color:var(--tmf-mute);font-size:12px;padding:4px;user-select:none;-webkit-user-select:none}
.tmf-modal-key-reveal:hover{color:var(--tmf-text)}
.tmf-modal-toggle{display:flex;align-items:center;gap:8px;margin-top:12px;font-weight:400;color:var(--tmf-text);cursor:pointer}
.tmf-modal-toggle input{width:auto;accent-color:var(--tmf-accent)}
.tmf-modal-cats{margin-top:4px}
.tmf-modal-cat-row{display:flex;gap:8px;margin-bottom:8px;align-items:center}
.tmf-modal-cat-row input{min-width:0}
.tmf-modal-cat-row .tmf-modal-cat-name{flex:1 1 36%}
.tmf-modal-cat-row .tmf-modal-cat-formula{flex:1 1 34%}
.tmf-modal-cat-row .tmf-modal-cat-qty{flex:1 1 30%}
.tmf-modal-cat-head{display:flex;gap:8px;margin:0 0 4px;font-size:12px;line-height:16px;color:var(--tmf-mute)}
.tmf-modal-cat-head span:nth-child(1){flex:1 1 36%}
.tmf-modal-cat-head span:nth-child(2){flex:1 1 34%}
.tmf-modal-cat-head span:nth-child(3){flex:1 1 30%}
.tmf-modal-cat-head span:nth-child(4){flex:0 0 24px}
.tmf-modal-cat-del{cursor:pointer;color:var(--tmf-mute);flex:0 0 auto;width:24px;height:24px;display:flex;align-items:center;justify-content:center;border-radius:6px}
.tmf-modal-cat-del:hover{color:var(--tmf-bad);background:var(--tmf-bg2)}
.tmf-modal-addcat,.tmf-modal-resetcat,.tmf-modal-clearexcl{cursor:pointer;background:transparent;color:var(--tmf-text);border:1px solid var(--tmf-line);border-radius:8px;height:32px;padding:0 12px;font:400 13px/16px var(--tmf-sans);margin:4px 8px 0 0;transition:background-color .15s var(--tmf-ease)}
.tmf-modal-addcat:hover,.tmf-modal-resetcat:hover,.tmf-modal-clearexcl:hover{background:var(--tmf-bg2)}
.tmf-modal-actions{position:sticky;bottom:-20px;display:flex;gap:8px;justify-content:flex-end;margin:20px -20px -20px;padding:12px 20px;background:var(--tmf-bg);border-top:1px solid var(--tmf-line)}
.tmf-modal-actions button{cursor:pointer;height:36px;padding:0 16px;border-radius:8px;border:1px solid var(--tmf-line);background:var(--tmf-bg2);color:var(--tmf-text);font:500 13px/16px var(--tmf-sans);transition:background-color .15s var(--tmf-ease),transform .15s var(--tmf-ease)}
.tmf-modal-actions button:hover{background:#2c2c2f}
.tmf-modal-actions button:active{transform:scale(.98)}
.tmf-modal-save{background:var(--tmf-text)!important;border-color:transparent!important;color:var(--tmf-deep)!important}
.tmf-modal-save:hover{background:#fff!important}
.tmf-modal-help{margin-top:12px;font-size:12px;color:var(--tmf-mute);line-height:20px}
.tmf-modal-help summary{cursor:pointer;color:var(--tmf-dim);font-weight:500;font-size:13px}
.tmf-modal-help code{background:var(--tmf-deep);padding:0 4px;border-radius:4px;color:var(--tmf-text);font-family:var(--tmf-mono)}
.tmf-modal-help p{margin:8px 0}
.tmf-modal-error{margin:4px 0 8px;padding:8px 12px;border-radius:8px;background:rgba(229,72,77,.1);border:1px solid rgba(229,72,77,.4);color:#f4a3a5;font-size:12px;line-height:16px}
.tmf-tabs{display:flex;gap:4px;margin:12px 0 8px;padding:4px;background:var(--tmf-deep);border:1px solid var(--tmf-line);border-radius:12px}
.tmf-tab{flex:1;text-align:center;cursor:pointer;padding:6px 8px;border-radius:8px;font:500 13px/20px var(--tmf-sans);color:var(--tmf-mute);user-select:none;-webkit-user-select:none;transition:background-color .15s var(--tmf-ease),color .15s var(--tmf-ease)}
.tmf-tab:hover{color:var(--tmf-text)}
.tmf-tab.tmf-tab--on{background:var(--tmf-bg2);color:var(--tmf-text);box-shadow:inset 0 1px 0 rgba(255,255,255,.08)}
.tmf-modal--bazaar .tmf-modal-cat-formula,.tmf-modal--bazaar .tmf-modal-resetcat{display:none}
.tmf-modal--bazaar .tmf-modal-cat-head span:nth-child(2){display:none}
.tmf-modal--bazaar .tmf-modal-cat-row .tmf-modal-cat-name{flex:1 1 55%}
.tmf-modal--bazaar .tmf-modal-cat-row .tmf-modal-cat-qty{flex:1 1 45%}
.tmf-modal--bazaar .tmf-modal-cat-head span:nth-child(1){flex:1 1 55%}
.tmf-modal--bazaar .tmf-modal-cat-head span:nth-child(3){flex:1 1 45%}
.tmf-modal input.tmf-modal-invalid{border-color:var(--tmf-bad)!important;outline:2px solid rgba(229,72,77,.4)!important;outline-offset:1px}

/* Progress cues on rows */
.tmf-row-busy{outline:2px solid var(--tmf-accent);outline-offset:-2px;background:rgba(76,195,138,.1)!important;transition:background-color .2s var(--tmf-ease)}
.tmf-row-wait{outline:2px solid var(--tmf-warn);outline-offset:-2px;background:rgba(224,166,62,.1)!important}
.tmf-row-done,.tmf-row-skip,.tmf-row-fail{position:relative}
.tmf-update-all{background-image:linear-gradient(90deg,rgba(76,195,138,.22) var(--tmf-pct,0%),transparent var(--tmf-pct,0%))!important}

/* Session receipt: a till slip on paper, the one bright object in the interface */
.tmf-receipt{--paper:#efe9dc;--ink:#1d1a14;--ink2:#5c5546;--rule:#b8af9a;position:relative;margin:12px 0 16px;padding:20px 16px 24px;background:var(--paper);color:var(--ink);font:13px/20px var(--tmf-mono);font-variant-numeric:tabular-nums;border-radius:4px 4px 0 0;filter:drop-shadow(0 8px 16px rgba(0,0,0,.35))}
.tmf-receipt::after{content:'';position:absolute;left:0;right:0;bottom:-8px;height:8px;background:linear-gradient(135deg,var(--paper) 4px,transparent 0) 0 0/8px 8px,linear-gradient(225deg,var(--paper) 4px,transparent 0) 0 0/8px 8px}
.tmf-receipt-empty{color:var(--ink2);text-align:center;padding:16px 0}
.tmf-receipt-hero{padding-bottom:16px;margin-bottom:8px;border-bottom:1px dashed var(--rule)}
.tmf-receipt-hero .tmf-rbig{font:500 28px/32px var(--tmf-mono);color:var(--ink)}
.tmf-receipt-hero .tmf-rcap{font-size:12px;line-height:16px;color:var(--ink2)}
.tmf-receipt-stats{display:flex;gap:16px;margin-top:12px}
.tmf-receipt-stats>div{flex:1 1 0;min-width:0}
.tmf-receipt-stats .tmf-rval{font-weight:500;color:var(--ink);font-size:13px;word-break:break-word}
.tmf-receipt-gain{color:#1f7a4d!important}
.tmf-receipt-loss{color:#b3261e!important}
.tmf-receipt-list{margin:0}
.tmf-ritem{display:flex;align-items:flex-start;gap:8px;padding:8px 0}
.tmf-ritem .tmf-rleft{min-width:0;flex:0 1 auto}
.tmf-ritem .tmf-rname{color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tmf-ritem .tmf-rsub{color:var(--ink2);font-size:12px;line-height:16px}
.tmf-ritem .tmf-rleader{flex:1 1 16px;min-width:16px;height:16px;margin-top:2px;border-bottom:1px dotted var(--ink2);opacity:.6}
.tmf-ritem .tmf-rright{text-align:right;flex:0 0 auto}
.tmf-ritem .tmf-rtotal{color:var(--ink)}
.tmf-ritem .tmf-rdelta{font-size:12px;line-height:16px;color:var(--ink2)}
.tmf-receipt-warn{margin-top:12px;padding:8px 12px;border:1px dashed #8a5a00;color:#6b4500;font-size:12px;line-height:16px}
.tmf-receipt-warn b{display:block;margin-bottom:4px;font-weight:500}
.tmf-receipt-note{margin-top:16px;padding-top:12px;border-top:1px dashed var(--rule);font:12px/16px var(--tmf-sans);color:var(--ink2)}
`);

    addStyle(`.tmf-changelog-release{margin:0 0 20px}.tmf-changelog-release:last-of-type{margin-bottom:0}.tmf-changelog-ver{display:flex;align-items:baseline;gap:8px;margin:0 0 8px}.tmf-changelog-ver b{color:var(--tmf-text);font:500 13px/20px var(--tmf-mono)}.tmf-changelog-date{color:var(--tmf-mute);font-size:12px;margin-left:auto}.tmf-changelog-badge{color:var(--tmf-accent);font-size:12px;line-height:16px}.tmf-changelog-items{margin:0;padding-left:16px;color:var(--tmf-dim)}.tmf-changelog-items li{margin:0 0 8px}.tmf-changelog-items code{background:var(--tmf-deep);padding:0 4px;border-radius:4px;color:var(--tmf-text);font-family:var(--tmf-mono)}`);

    const lastSeenVersionKey = "freaky-market-helper-last-seen-version";
    // Newest release first. Everything a user could have skipped over is listed, so updating
    // across several versions still shows the whole gap in one popup. A release marked
    // `silent: true` is left out of that and never opens the popup by itself; it is listed
    // only when the popup is opened from the menu. Leaving the flag off means false.
    // Write every line for a player, not a developer: one short sentence, plain words,
    // what changed for them rather than what changed in the code.
    const CHANGELOG = [
        {
            version: "1.8.0",
            date: "2026-12-30",
            changes: [
                'New: other players\' bazaars now show as one list, top to bottom. Turn it off with List view on the panel.',
                'New: hide or show the item pictures in that list with Item pictures on the panel.',
                'New: the Item, Price and Stock headings stay in view while you scroll the list.',
                'New: Buy, Yes and Done sit in the same spot on the row, so you can finish a purchase without moving your mouse.'
            ]
        },
        {
            version: "1.7.11",
            date: "2026-12-29",
            silent: true,
            changes: [
                'Select all and Fill favourites now skip weapons, armor and clothes you have equipped. The message at the end says how many were skipped.'
            ]
        },
        {
            version: "1.7.10",
            date: "2026-12-28",
            changes: [
                'Fixed: with several rows of the same item, such as weapons with different stats, Update all, Update favourites and Fill favourites only did the first one. Now every row gets its own press.'
            ]
        },
        {
            version: "1.7.9",
            date: "2026-12-28",
            silent: true,
            changes: [
                'Removed the empty space in the panel. While a run is going, Stop now takes the place of Settings, so the buttons still never move while you tap Next.',
                'The minimised FMH button is now a coin with a ridged edge that turns when you point at it. It opens, drags and docks to a side as before.'
            ]
        },
        {
            version: "1.7.8",
            date: "2026-12-28",
            silent: true,
            changes: [
                'Fixed: the text on the white Fill favourites / Update favourites button no longer disappears when you point at it.'
            ]
        },
        {
            version: "1.7.7",
            date: "2026-12-28",
            changes: [
                'Fixed: tapping a price box on the bazaar Manage page no longer changes the price. With Dollar bazaar on, it could set a listing to $1. Use the Update button there instead.',
                'Fixed: rounding no longer turns cheap items into $1 items. If the price would round to nothing, the exact price is kept. Dollar bazaar now always lists at exactly $1.',
                'Fixed: <code>[bazaar]</code> prices now skip your own bazaar when Torn\'s page shows who you are, so you no longer undercut yourself.',
                'Fixed: a price that loads slowly can no longer land on the wrong item, or replace a price you typed while waiting.',
                'Fixed: pressing Fill and Clear quickly no longer leaves an amount without a price.',
                'Fixed: Update all now waits for your press before items that load late, like every other item.',
                'The panel now always fits your screen and scrolls when it is long. Drag it by its title.',
                'Fill, Update and Clear are now solid buttons, so you can read them in light mode too.',
                'Settings now shows what is wrong right under the field. Messages stay clear of the panel, and long ones stay up longer.'
            ]
        },
        {
            version: "1.7.6",
            date: "2026-12-27",
            changes: [
                'Clear all has its own button under Select all. Select all never turns into Clear all any more: once everything showing is filled, pressing it again changes nothing.',
                'The panel now collapses into a small FMH button instead of a wide title bar. Tap it to open the panel, tap the panel\'s title to close it.',
                'Drag the FMH button near the left or right side and it attaches there as a half circle. Drop it anywhere else and it floats as a full circle.',
                'Dragging the open panel near an edge no longer closes it. Push it past the side of the screen to collapse it.'
            ]
        },
        {
            version: "1.7.5",
            date: "2026-12-27",
            changes: [
                'Roomier Manage rows on phones: the Update button is now a small refresh icon, so item names have space and Torn\'s own arrow stays inside the row. Desktop is unchanged.'
            ]
        },
        {
            version: "1.7.4",
            date: "2026-12-26",
            changes: [
                'Fixed the Manage page: finished rows were turning into solid green blocks that hid the items. The coloured marker is now a thin strip at the left edge of each row.'
            ]
        },
        {
            version: "1.7.3",
            date: "2026-12-26",
            changes: [
                'New Check rows button on the Add pages. It looks through every row for an amount with no price, which is what Torn calls a missing price, and marks those rows in red.',
                'Torn\'s own Select All / Clear all links wipe the amounts without telling the script. The buttons now notice that and go back to Fill, so a row never says Clear while Torn has nothing selected.'
            ]
        },
        {
            version: "1.7.2",
            date: "2026-12-26",
            changes: [
                'Fixed the panel jumping while you tap Next. The Stop row now has its own fixed spot at the bottom, so every button stays exactly where it is during a run.',
                'Pressing another bulk button while a run is going no longer starts a second run. It tells you to press Next or Stop instead.'
            ]
        },
        {
            version: "1.7.1",
            date: "2026-12-26",
            changes: [
                'Built to follow Torn\'s scripting rules: the script never clicks for you any more, and every item is one press from you.',
                'Fill favourites, Select all and Update all now work one item per press. The first press does the first item, then the button turns into Next. A Stop row appears while a run is going.',
                'Tick boxes (single-item rows such as clothing) and opening a row on the Manage page are yours to do. Update all asks you to open a closed row, then press Next.',
                'Update all no longer scrolls the page to load your whole list. Scroll down yourself and press it again for more items.',
                'When the API limit is hit you are told, and the next press tries the same item again.',
                'API errors for an inactive owner or a paused key are handled like a wrong key: the saved key is removed.',
                'The script description, the key prompt and Settings now say how your API key is used.'
            ]
        },
        {
            version: "1.7.0",
            date: "2026-12-26",
            changes: [
                'A new look. One flat graphite theme with a muted green accent, one set of line icons instead of emoji, sentence-case labels, and no gradients or glow.',
                'The panel is tidier: one clear Fill favourites button on top, then a plain list of actions. Fill and Update buttons are quiet green outlines, and the star is a line icon that fills in when it is a favourite.',
                'Settings now keeps its Save and Cancel buttons pinned at the bottom while you scroll.',
                'The session receipt is now a till slip: totals at the top, each item with a dotted line to its price, and green or red for how it compares to market.'
            ]
        },
        {
            version: "1.6.13",
            date: "2026-12-19",
            changes: [
                'Update all and Fill All now show where they are: the item being priced gets a green frame (amber while waiting for the API limit) and the page follows it. Finished rows get a coloured bar on the left: green updated, grey left alone, red failed.',
                'The Update all button shows the position and a progress fill ("Stop 12/120"), and a countdown while it waits for the API limit.',
                'Update all now covers the whole bazaar, top to bottom: it scrolls to load the entire list first, checks every listing against the current price and your current settings, and takes a second look at the end for anything Torn drew late. Rows already at the right price are counted as "already up to date".',
                'New Select all button in the panel on Add Items: prices and fills every item showing, top to bottom, with the same progress cues. With a category tab open it only does that tab. When everything showing is filled it turns into Clear all. It waits out the API limit like Update all, and Stop pauses it.',
                'A saved place from an interrupted run is only reused while your price formula and rounding are unchanged; change a setting and the next run checks every item again.',
                'Fixed: the $1 mode on Add Items could carry over and make Update all set listings to $1. Update all now always uses your Bazaar price setting.'
            ]
        },
        {
            version: "1.6.12",
            date: "2026-12-19",
            changes: [
                'Update all no longer gives up when the Torn API limit is hit. It waits for the limit to refresh (the button shows a countdown) and carries on with the same item, for as long as it takes. Press Stop to pause.',
                'Update all remembers which items it has finished (item ids only, for 30 minutes). If you stop it, reload the page or it is interrupted, pressing Update all again continues where it left off instead of starting over.'
            ]
        },
        {
            version: "1.6.11",
            date: "2026-11-06",
            changes: [
                'Pressing Fill, Update, the star or the select box no longer opens the item description. The press stays on our button instead of reaching the item bar underneath.',
                'That also fixes the quantity sometimes not filling: opening the description made Torn redraw the row and wipe the amount. After a Fill the script now double-checks the amount and puts it back if it was lost.',
                'Fill All only fills the favourites you can actually see. If you have a category tab open, favourites in other tabs are left alone.'
            ]
        },
        {
            version: "1.6.10",
            date: "2026-11-06",
            changes: [
                'Fixed the Bazaar Manage page on Torn PDA: every item now gets its own Update button and star, and each one is priced from its own item. Before, one row could pick up the whole list, so prices came out wrong.',
                'New Update all button in the panel on Manage: re-prices every listing in one go (tap it again to stop). Press Save changes afterwards to keep the new prices.',
                'Listings priced at $1 are never changed by Update or Update all, so your $1 deals stay as they are. Items you marked excluded are skipped by Update all too.',
                'Tidied up the buttons: Fill and Update are now the same green, same size on every page, and the panel only shows what works on the page you are on (receipt and $1 mode on Add Items, Update all on Manage).'
            ]
        },
        {
            version: "1.6.9",
            date: "2026-10-23",
            changes: [
                'Fixed the panel on phones (Torn PDA): tapping its title now opens and closes it properly.',
                'Fixed Quick changes overwriting Settings: after you save in Settings, the quick panel now shows what you saved and can no longer put an older preset back.',
                'The session receipt now starts fresh on every page refresh, and nothing from it is kept in storage.',
                'Redesigned the session receipt: a big total at the top, then a clean list with the quantity, price and how far each listing is above or below market.'
            ]
        },
        {
            version: "1.6.8",
            date: "2026-10-20",
            changes: [
                'New NPC warning: if a Torn shop would pay more for an item than your listing nets after tax, its Fill button and price box turn amber (hover to see the price and which NPC pays it), and a manual fill says so. The session receipt lists those items too.',
                'It needs your Torn API key, uses one request every 14 days, and can be switched off in Quick changes.'
            ]
        },
        {
            version: "1.6.7",
            date: "2026-10-20",
            changes: [
                'The Bazaar Add page now matches Manage: the star sits right after the item name, the Fill button sits in the middle of the row, and the price column holds only the price box.',
                'The extra select box on Bazaar Add rows is gone. Ticking Torn\'s own box on a row now prices it for you, and unticking takes that price back.'
            ]
        },
        {
            version: "1.6.6",
            date: "2026-10-20",
            changes: [
                'The Fill All bar is now a small drop-down panel. Click its title to open or close it. Open, it lists Fill All, Session receipt, Settings and (on the Bazaar) Dollar bazaar as labelled rows. You can still drag it by the title.',
                'New "Quick changes" section in the panel: switch your price formula, quantity and rounding right there, with presets, without opening Settings. It saves as you change it.',
                'You can save your own presets: type a name and press Save in Quick changes. A custom preset remembers the formula, quantity and rounding together. Item Market and Bazaar keep their own lists.',
                'New "Round direction" setting: round to the nearest, always down (so you undercut), or always up (so you never list below the number).'
            ]
        },
        {
            version: "1.6.5",
            date: "2026-10-20",
            changes: [
                'New "Round listed price" setting: round every listing to the nearest $10, $100 or $1,000, or leave it exact. Item Market and Bazaar each keep their own choice.'
            ]
        },
        {
            version: "1.6.4",
            date: "2026-10-20",
            changes: [
                'On the Bazaar Manage page the Update button now sits in the Details column of each listing. The favourite star stays beside the item name.'
            ]
        },
        {
            version: "1.6.3",
            date: "2026-10-20",
            changes: [
                'Removed the message that popped up after every fill ("$12,939 = 2%[market] on market value..."). Errors still show a message.',
                'On the Bazaar Manage page the Update button now sits right after each item name, so it no longer crowds the price box off the edge of the screen.'
            ]
        },
        {
            version: "1.6.2",
            date: "2026-10-20",
            changes: [
                'Fixed: the Update button did not show up on the Bazaar Manage page. It now sits next to each active listing and re-prices it with your Bazaar setting.',
                'Fixed: item names on the bazaar receipt no longer start with the "x3" count.'
            ]
        },
        {
            version: "1.6.1",
            date: "2026-10-20",
            changes: [
                'On the Bazaar Manage page each listing now has a blue <code>Update</code> button. Click it to re-price that listing with your Bazaar setting, as often as you like. It never flips to Clear.',
                'Update only sets the price box. Confirm the change with Torn\'s own save button as usual.'
            ]
        },
        {
            version: "1.6.0",
            date: "2026-10-20",
            changes: [
                'Renamed to Freaky Market Helper. Your settings, favourites and receipt carry over automatically.'
            ]
        },
        {
            version: "1.5.0",
            date: "2026-10-20",
            changes: [
                'New: dollar bazaar mode. On the Bazaar pages the Fill All bar has a <code>$1</code> button. Turn it on and every Fill, tick or Fill All lists the item for $1, with no price lookup and no API key needed.',
                'The amount still follows your Bazaar quantity setting. Turn the button off to go back to normal pricing.'
            ]
        },
        {
            version: "1.4.1",
            date: "2026-10-20",
            changes: [
                'The Bazaar Manage page now has the Fill button, select box and favourite star on each row too, using your Bazaar settings. Fill All works there as well.',
                'Re-pricing a listing on Manage does not add to the session receipt, since that only tracks items you add.'
            ]
        },
        {
            version: "1.4.0",
            date: "2026-10-20",
            changes: [
                'The Item Market and the Bazaar now keep separate settings. Settings has a tab for each, so a price, quantity or category rule saved on one no longer changes the other.',
                'Favourites, excluded items and the session receipt are separate for each page too.',
                'Your existing Item Market settings carry over untouched. The Bazaar starts from your current quantity until you save its tab.'
            ]
        },
        {
            version: "1.3.0",
            date: "2026-10-20",
            changes: [
                'New: the Bazaar Add Items page now has the same tools as the Item Market. Each row gets a Fill button, a select box and a favourite star, and the Fill All bar and the session receipt work there too.',
                'Bazaar rows are priced with your Bazaar page setting (<code>-5[bazaar]</code> by default). Bazaar sales carry no tax, so the receipt shows them untaxed.'
            ]
        },
        {
            version: "1.2.0",
            date: "2026-10-20",
            changes: [
                'New: the Bazaar page. Click a price box and it fills in the price, like the old Bazaar Auto Price script. Click an amount box and it fills in how many you own.',
                'The bazaar price is its own setting, <code>-5[bazaar]</code> by default (cheapest bazaar minus $5). Change it in settings; it takes the same formulas as everywhere else.',
                'The amount follows your quantity setting, so <code>max-1</code> keeps one back here too.'
            ]
        },
        {
            version: "1.1.5",
            date: "2026-10-20",
            silent: true,
            changes: [
                'Minor updates now arrive quietly: they are listed here, but no longer open this popup on their own.'
            ]
        },
        {
            version: "1.1.0",
            date: "2026-09-21",
            changes: [
                'New: price ranges. Put <code>min()</code> and <code>max()</code> inside each other to keep a price between a floor and a ceiling.',
                '<code>min(max(-1[0], +10%[market]), -1[14])</code> undercuts the cheapest listing, but never goes below 10% over market value, and never above the 15th listing &minus; $1.',
                'Handy when a big stack would otherwise make you the cheapest seller and you would rather sit further down the list.'
            ]
        },
        {
            version: "1.0.0",
            date: "2026-09-07",
            changes: [
                'New: combine price sources. Write <code>-1[bazaar] | -1[0]</code> and both are priced, then the higher one is filled. Use it to put a floor under a source that sometimes goes cheap.',
                'The same thing spelled out is <code>max(-1[bazaar], -1[0])</code>. Use <code>min(-1[bazaar], -1[0])</code> instead to fill the lower one and undercut whichever source is cheapest.',
                'Settings now checks what you type. A price or quantity it cannot use is refused with a note saying which field is wrong and why, instead of being saved and failing on every item later.'
            ]
        },
        {
            version: "0.13.3",
            date: "2026-09-07",
            changes: [
                'Fixed: the <code>[bazaar]</code> prices never worked at all. They do now.',
                'Your userscript manager may ask for a new permission on this update. Say yes, or bazaar prices stay broken.',
                'If you only use bazaar prices, the script no longer asks for a Torn API key it does not need.',
                'A bazaar price that cannot be fetched now tells you why, instead of failing quietly.'
            ]
        },
        {
            version: "0.13.0",
            date: "2026-09-02",
            changes: [
                'New: see what items go for in player bazaars, not just the item market. Put <code>[bazaar]</code> in your price setting for the cheapest bazaar listing. No API key needed.',
                'Also <code>[bazaar:2]</code> for the 3rd cheapest, <code>[bazaar:avg]</code> for the average and <code>[bazaar:median]</code> for the middle price.',
                'Useful for spotting when the item market has drifted away from what an item really sells for.',
                'Sponsored, stale and silly-cheap listings are ignored, so one troll price cannot drag Fill All down.',
                'The prices popup lists bazaar listings too, so you can see what you are pricing against.',
                'An item with no bazaar price falls back to the item market instead of failing.',
                'Fixed: a price with no discount, such as <code>[market]</code> on its own, no longer errors.',
                'New: this popup. After an update it lists what changed, then stays quiet until the next one.'
            ]
        }
    ];

    const pages = { "AddItems": 10, "ViewItems": 20, "Other": 0};

    // Favourites are deliberately stored under a market-filler-specific key,
    // separate from the bazaar-filler favourites list.
    const favouritesStorageKey = isBazaarPage ? "freaky-market-helper-bazaar-favourites" : "freaky-market-helper-favourites";
    let favourites = loadFavourites();

    // Session receipt ledger (see "Session receipt" below). Declared up here because the Fill All
    // bar is built before that section is reached.
    const sessionKey = isBazaarPage ? "freaky-market-helper-bazaar-session" : "freaky-market-helper-session";
    let session = loadSession();

    // Excluded items are never touched by Fill All, and a manual Fill on one warns first.
    // An item is either neutral, a favourite or excluded — never two of those at once.
    const excludedStorageKey = isBazaarPage ? "freaky-market-helper-bazaar-excluded" : "freaky-market-helper-excluded";
    let excluded = loadExcluded();

    // Per-category price-delta overrides + a persistent item→category(type) cache.
    // Item categories are immutable, so caching them avoids extra API calls when picking
    // which price source a category's formula needs.
    const categoryDeltasKey = "freaky-market-helper-category-deltas";
    // Per-category quantity overrides live in their own map so the existing delta entries keep
    // their shape (a bare formula string) and upgrade without migration.
    const CATEGORY_QUANTITIES_KEY_MARKET = "freaky-market-helper-category-quantities";
    const CATEGORY_QUANTITIES_KEY_BAZAAR = "freaky-market-helper-bazaar-category-quantities";
    const categoryQuantitiesKey = isBazaarPage ? CATEGORY_QUANTITIES_KEY_BAZAAR : CATEGORY_QUANTITIES_KEY_MARKET;
    const itemCategoryCacheKey = "freaky-market-helper-item-categories";
    // Item types are mostly immutable but Torn occasionally recategorises an item, so cached
    // categories are re-verified from each response and forcibly refreshed once past this TTL.
    const CATEGORY_TTL_MS = 14 * 24 * 60 * 60 * 1000;
    const SETTINGS_CATEGORIES = ["Melee","Primary","Secondary","Defensive","Temporary","Drug","Medical","Booster","Energy Drink","Alcohol","Candy","Enhancer","Clothing","Jewelry","Material","Flower","Plushie","Car","Supply Pack","Special","Collectible","Artifact","Tool","Other"];
    let categoryDeltas = loadCategoryDeltas();
    let categoryQuantities = loadCategoryQuantities();
    let itemCategoryCache = loadItemCategoryCache();

    // NPC warning: what a Torn shop pays for each item (the "sell_price" in Torn's item list). One
    // request for the whole list fills this, then it is reused for 14 days, so warning on every
    // row costs no extra requests while filling. Needs a Torn API key; without one it stays quiet.
    const NPC_WARN_KEY = "freaky-market-helper-npc-warning";
    const NPC_PRICES_KEY = "freaky-market-helper-npc-prices";
    const NPC_PRICES_TTL_MS = 14 * 24 * 60 * 60 * 1000;
    const NPC_RETRY_MS = 10 * 60 * 1000;
    const npcItemsUrl = "https://api.torn.com/torn/?selections=items&key={apiKey}&comment=MarketFiller";
    // Which NPC shop deals in each item. Built from tornstats.com/shops (stock lists, by item id) and the
    // Torn wiki 'can be sold' tables (by name). A shop that stocks an item also buys it back. Items
    // missing here still get a warning; it just says "NPC" without a name.
    const NPC_SHOP_IDS = {"Big Al's Gun Shop":[1,2,3,12,13,650,392,649,14,5,648,647,6,173,15,7,22,16,176,23,646,9,18,33,174,10,27,19,28,34,29,49,30,25,24,32],"Sally's Sweet Shop":[310,210,209,920],"TC Clothing":[404],"Bits 'n' Bobs":[97,403,186,560,182,215,401,183,129,64,184,181,187,394,180,857,859,858,861,860,862,856,863,172,1361],"Jewelry Store":[51,52,53,54],"Super Store":[417,61,44,957,956,1123],"Docks":[498,500,495,506,502,504,503,93,512,515,508,82,85,521,517,499,518,514,509,79,511],"Post Office":[372,377,378,379],"Pharmacy":[68,67,66,731,465,464,814,463,1249,1143],"Nikeh Performance":[329,330,331,106,1268],"Recycling Center":[1270,1233],"Print Store":[1321,1322,1316,1319,1318,1290,1382]};
    const NPC_SHOP_NAMES = {"Sally's Sweet Shop":["Bag of Bloody Eyeballs","Bag of Bon Bons","Bag of Candy Kisses","Bag of Chocolate Kisses","Bag of Chocolate Truffles","Bag of Humbugs","Bag of Sherbet","Bag of Tootsie Rolls","Big Box of Chocolate Bars","Box of Bon Bons","Box of Chocolate Bars","Box of Extra Strong Mints","Box of Sweet Hearts","Jawbreaker","Lollipop","Pixie Sticks"],"TC Clothing":["Bandana","Bikini","Bloody Apron","Coconut Bra","Diving Gloves","Festive Socks","Flippers","Jacket","Kabuki Mask","Mediocre T-Shirt","Mountie Hat","Peg Leg","Proda Sunglasses","Santa Boots","Santa Gloves","Santa Hat","Santa Jacket","Santa Trousers","Snorkel","Speedo","Sports Shades","Straitjacket","Sweater","Tank Top","Trainers","Trench Coat","Wetsuit","Witch's Hat"],"Recycling Center":["Afro Comb","Beach Ball","Blanket","Bleaching Tray","Boat Engine","Bottle Cap","Broom","Bull Semen","Bunch of Black Roses","Bunch of Carnations","Bunch of Flowers","Car Battery","Cigar Cutter","Clippers","Compass","Cosmetics Case","Crazy Straw","Crockpot","Daffodil","Dart Board","Dentures","Detergent","Dozen Roses","DVD Player","Family Photo","Fire Hydrant","Fishing Rod","Floor Cleaner","Formaldehyde","Funeral Wreath","Garden Gnome","Grain","Hard Drive","Hockey Stick","Headphones","Jade Buddha","Jigsaw Puzzle","Lipstick","Lubricant","Magazine","Maneki Neko","Mayan Statue","Microwave","Mix CD","Model Space Ship","Model Spine","Mop","Mouthwash","Nodding Turtle","Nitrous Tank","Notepad","Oxygen Tank","Pack of Cuban Cigars","Pack of Music CDs","Paperclips","Pele Charm","Perfume","Persian Rug","Phone Card","Picture Frame","Plunger","Razor Wire","RS232 Cable","Scalp Massager","Scrap Metal","Sensu","Sextant","Shampoo","Shaving Foam","Ship in a Bottle","Silver Cutlery Set","Single Red Rose","Snowboard","Soap on a Rope","Soccer Ball","Spoon","Stamp Collection","Stapler","Steel Drum","Subway Pass","Tampon","Tailor's Dummy","Tin Can","Tire","Toothbrush","Toothpaste","Towel","Tractor Part","Travel Mug","Umbrella","Vitamins","Yakitori Lantern","Yucca Plant"],"Print Store":["ATM Key","Adhesive Plastic","Bank Check","Birth Certificate","Cardstock","Collection Bucket","Concert Ticket","Credit Card","Crushed Enamel","Diploma","Driver's License","Fountain Pen","Glue","ID Badge","Lanyard","License Plate","Medical License","Ordination Certificate","Parking Permit","Passport","Perforator","Police Badge","Prescription","Sewing Kit","Skeleton Key","Travel Visa"],"Pawn Shop":["Bearer Bond","Counterfeit Manga","Priceless Painting","Raw Ivory","Donator Pack"]};
    // For an item neither list names: the shop that deals in its type. Checked against the full item
    // list, this matched the stock lists for 71 of 72 items, so it is a good guess, not a certainty.
    const NPC_SHOP_BY_TYPE = { "Melee": "Big Al's Gun Shop", "Primary": "Big Al's Gun Shop", "Secondary": "Big Al's Gun Shop",
        "Defensive": "Big Al's Gun Shop", "Car": "Docks", "Jewelry": "Jewelry Store", "Plushie": "Bits 'n' Bobs",
        "Flower": "Bits 'n' Bobs", "Candy": "Sally's Sweet Shop", "Clothing": "TC Clothing" };
    let npcWarnOn = localStorage.getItem(NPC_WARN_KEY) !== '0';
    let npcPrices = null;      // { ts, prices: { itemId: sellPrice } }
    let npcLoading = null;
    let npcFailedAt = 0;
    try {
        let stored = JSON.parse(localStorage.getItem(NPC_PRICES_KEY) ?? 'null');
        if (stored != null && typeof stored.ts === 'number' && stored.prices != null && typeof stored.prices === 'object' && stored.shops != null){
            npcPrices = stored;
        }
    } catch (error) {
        npcPrices = null;
    }

    // "Fill All" auto-fill mode state. One activation fills each favourite item once;
    // rows appearing later (category/tab switches) are picked up by the mutation observer.
    // A row that is still rate-limited after this many pauses is given up on, so one stubborn
    // item cannot hold the whole run (and the API) hostage.
    let autoFillActive = false;
    let autoFillLoopRunning = false;
    let autoFillQueue = [];
    let autoFillDone = new WeakMap(); // row -> item id: several rows can hold the same item
    let autoFillRetries = new Map();
    let toastTimer = null;
    // Set once Torn's chat z-index is detected, so our floating UI sits just below the
    // chat (an open chat window covers it instead of the button overshadowing the chat).
    let chatRelativeZBase = null;
    let chatZRetries = 0;
    const CHAT_Z_MAX_RETRIES = 20;

    // Draggable panel that collapses into a small FMH button. Position + minimised state persist across visits.
    const fillAllStateKey = "freaky-market-helper-fillall-pos";
    const FILLALL_EDGE_SNAP_PX = 40;       // drop the FMH button within this of a side → half circle
    const FILLALL_DRAG_THRESHOLD_PX = 6;   // movement before a press counts as a drag
    const FILLALL_VIEWPORT_MARGIN_PX = 4;  // keep this gap from the edge when not snapped
    let fillAllState = loadFillAllState();

    // The 5% fee is an Item Market fee. A bazaar sale is assumed to carry none, so the receipt and
    // the fill toast take nothing off on the bazaar pages.
    const BAZAAR_TAX = 0;
    const marketTaxFactor = isBazaarPage ? 1 - BAZAAR_TAX : 1 - getCurrentMarketTax();
    let currentPage = pages.Other;
    let holdTimer;
    // Set when a press-and-hold has opened the settings, so the click that follows the release
    // is swallowed instead of also filling the row.
    let holdFired = false;
    // Falling back to the body keeps the scan and the observer alive if the root is renamed
    // or has not mounted yet; the row selectors below are specific enough to stay correct.
    const observerTarget = document.querySelector("#item-market-root") ?? document.querySelector("#bazaarRoot") ?? document.body;
    const observerConfig = { attributes: false, childList: true, characterData: false, subtree: true };

    // Debounced whole-root scan instead of matching specific mutation targets: rows on the
    // Add Items and Your Items (view listings) pages mount at different depths (tab panels,
    // list containers, pagination), and target-based matching silently missed the latter.
    // AddFillButton is idempotent, so re-scanning already-processed rows is cheap.
    let scanScheduled = false;
    function scanAndInject() {
        scanScheduled = false;
        currentPage = getCurrentPage();
        syncPanelForPage();
        layoutShop();
        if (currentPage == pages.Other) {
            return;
        }
        if (isBazaarPage){
            scanBazaarRows(observerTarget);
        } else {
            observerTarget.querySelectorAll('[class*=itemRowWrapper___] > [class*=itemRow___]:not([class*=grayedOut___]) [class^=priceInputWrapper___]').forEach(x => AddFillButton(x));
        }
        if (autoFillActive) {
            enqueueVisibleFavourites();
        }
    }

    function scheduleScan() {
        if (!scanScheduled) {
            scanScheduled = true;
            requestAnimationFrame(scanAndInject);
        }
    }

    const observer = new MutationObserver(function(mutations) {
        for (const m of mutations) {
            if (m.addedNodes.length || m.removedNodes.length) {
                scheduleScan();
                return;
            }
        }
    });
    observer.observe(observerTarget, observerConfig);
    // Tab switches (#/addListing ↔ #/viewListing) don't always leave rows unprocessed,
    // but a scan on hashchange is cheap insurance against missed mutations.
    window.addEventListener("hashchange", scheduleScan);
    ensureFillAllUI();
    // Rows may already be in the DOM at script start (run-at: document-idle).
    scheduleScan();
    if (isBazaarPage) {
        initBazaarAutoPrice();
        // Some of Torn's buying steps only swap a class, which the row observer does not watch.
        new MutationObserver(function(){
            if (isBrowsingBazaar()){
                scheduleScan();
            }
        }).observe(observerTarget, { attributes: true, attributeFilter: ['class'], characterData: true, subtree: true });
    }

    // Tell the user what an update changed, the first time they land on the market after it.
    maybeShowChangelog();

    // Keep the Fill All bar on-screen (and flush to its edge if minimised) after a resize/rotate.
    window.addEventListener("resize", function() {
        let bar = document.querySelector(".tmf-fillall-bar");
        if (bar != null && fillAllState != null) {
            applyFillAllState(bar);
        }
    });

    function AddFillButton(itemPriceElement){
        const wrapperParent = findRowWrapper(itemPriceElement);
        if (wrapperParent == null){
            return;
        }
        let existingButton = wrapperParent.querySelector('.fmh-button');
        if (existingButton != null){
            // React may reuse this row's DOM for a different item (pagination, tab switches),
            // so the id the button was injected with can go stale.
            refreshRowItemId(wrapperParent);
            let existing = existingButton;
            setActionFlag(existing, existing.getAttribute('data-action-flag') ?? 'fill');
            return;
        }
        wrapperParent.classList.add('fmh-processed');
        let itemId = getRowItemId(wrapperParent);
        // Bazaar Add Items is laid out like Manage (see scanManageRows): the star sits after the item name, and the Fill
        // button (with the select box) goes in the cell between the name and the Qty box, the
        // equivalent of Manage's Details column. The price column keeps only the price box.
        // If that cell cannot be found, both go in a row of their own under the name.
        const bazaarAddRow = isBazaarPage && currentPage == pages.AddItems;
        let descHost = null;
        let detailsHost = null;
        if (bazaarAddRow){
            const nameCell = wrapperParent.querySelector('.name-wrap') ?? wrapperParent.querySelector('[class*=desc___]');
            const detailsCell = findBazaarDetailsCell(wrapperParent);
            if (nameCell != null && detailsCell != null){
                descHost = nameCell;
                detailsHost = detailsCell;
                detailsCell.classList.add('tmf-bz-details');
            } else if (nameCell != null){
                let controls = nameCell.querySelector('.tmf-bz-controls');
                if (controls == null){
                    controls = document.createElement('div');
                    controls.className = 'tmf-bz-controls';
                    nameCell.append(controls);
                }
                descHost = controls;
                detailsHost = controls;
            }
        }
        const span = buildFillButton(detailsHost != null, 'Fill', function(){
            // Resolved at click time rather than captured at injection, so a reused row
            // always prices the item it is showing now.
            let currentId = getRowItemId(wrapperParent);
            return currentId > 0 ? currentId : itemId;
        });

        const moneyGroup = itemPriceElement.querySelector('.input-money-group');
        const itemIdNum = parseInt(itemId, 10);
        if (!isNaN(itemIdNum) && itemIdNum > 0){
            wrapperParent.dataset.tmfItemId = itemIdNum;
            // First slot of the row's controls container — left of the anonymous button.
            const infoContainer = findInfoRow(itemPriceElement);
            const favHost = descHost ?? (isBazaarPage ? (moneyGroup.parentElement ?? moneyGroup) : (infoContainer ?? moneyGroup));
            // A re-render can remount the price wrapper while the row (and our star) survives;
            // guard against stacking a second star on re-scan.
            if (favHost.querySelector('.tmf-fav') == null){
                const favBtn = buildFavStar(itemIdNum, wrapperParent);
                if (descHost != null){
                    descHost.append(favBtn);
                } else {
                    favHost.prepend(favBtn);
                }
            }
            // Select box (Add Items only): tick it to price and fill the row, untick to clear it.
            const selectHost = (bazaarAddRow && detailsHost != null) ? detailsHost : favHost;
            // The bazaar already has its own tick box on each row, so it gets no second one from us:
            // ticking Torn's box prices the row instead (see scanBazaarInputs).
            if (currentPage == pages.AddItems && !bazaarAddRow && selectHost.querySelector('.tmf-select') == null){
                const selectBox = document.createElement('span');
                selectBox.className = 'tmf-select';
                selectBox.title = 'Select this item: prices it and fills the quantity. Click again to clear.';
                shieldFromRow(selectBox);
                selectBox.addEventListener('click', async function(e){
                    let currentId = getRowItemId(wrapperParent);
                    await triggerFill(span, currentId > 0 ? currentId : itemId);
                });
                if (selectHost === detailsHost && descHost !== detailsHost){
                    selectHost.append(selectBox);
                } else {
                    selectHost.prepend(selectBox);
                }
            }
            placeFillButton(span, detailsHost, moneyGroup);
            if (autoFillActive){
                enqueueFavouriteRow(wrapperParent);
            }
        } else {
            placeFillButton(span, detailsHost, moneyGroup);
        }
    }

    // Our controls sit on top of Torn's item bar, which toggles the item description when it is
    // tapped. Keep every press on our own control from reaching the bar underneath, so tapping
    // Fill, Update, the star or the select box never opens (or closes, and re-renders) the row.
    function shieldFromRow(el){
        ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend', 'touchcancel', 'keydown', 'keyup'].forEach(function(type){
            el.addEventListener(type, function(e){
                e.stopPropagation();
                if (type === 'click'){
                    e.preventDefault();
                }
            });
        });
    }

    // The Fill / Update button every row carries, built once for all pages so they look and behave
    // the same: a click fills (or updates) the row, a 2-second press opens the settings.
    function buildFillButton(inline, label, getId){
        const span = document.createElement('span');
        span.className = inline ? 'fmh-button fmh-inline' : 'fmh-button input-money-symbol';
        if (!inline){
            span.style.position = "relative";
        }
        span.setAttribute('data-action-flag', 'fill');
        shieldFromRow(span);
        span.addEventListener('click', async function(){
            if (holdFired){
                holdFired = false;
                return;
            }
            await triggerFill(span, getId());
        });
        span.addEventListener('mousedown', startHold);
        span.addEventListener('touchstart', startHold);
        span.addEventListener('mouseup', cancelHold);
        span.addEventListener('mouseleave', cancelHold);
        span.addEventListener('touchend', cancelHold);
        span.addEventListener('touchcancel', cancelHold);
        const input = document.createElement('input');
        input.type = 'button';
        input.className = 'fmh-btn';
        input.value = label;
        span.appendChild(input);
        return span;
    }

    // The favourite star next to an item's name, built once for all pages.
    function buildFavStar(itemId, row){
        const favBtn = document.createElement('span');
        favBtn.className = 'tmf-fav';
        renderFavIcon(favBtn, getItemState(itemId));
        favBtn.dataset.tmfItemId = itemId;
        shieldFromRow(favBtn);
        favBtn.addEventListener('click', function(e){
            // Read from the element, since refreshRowItemId may have retargeted it.
            let currentId = parseInt(favBtn.dataset.tmfItemId, 10);
            cycleItemState(currentId);
            if (autoFillActive && favourites.has(currentId)){
                enqueueFavouriteRow(row);
            }
        });
        return favBtn;
    }

    // The cell of a bazaar Add Items row that sits between the name and the Qty box: the one
    // holding the market-price text, never the cell with Torn's own tick box.
    function findBazaarDetailsCell(row){
        const nameEl = row.querySelector('.name-wrap');
        const amountEl = row.querySelector('.amount');
        if (nameEl == null || amountEl == null){
            return null;
        }
        let common = nameEl;
        while (common != null && !common.contains(amountEl)){
            common = common.parentElement;
        }
        if (common == null){
            return null;
        }
        const childOf = function(el){
            while (el.parentElement != null && el.parentElement !== common){
                el = el.parentElement;
            }
            return el;
        };
        const kids = Array.from(common.children);
        const from = kids.indexOf(childOf(nameEl));
        const to = kids.indexOf(childOf(amountEl));
        if (from < 0 || to <= from){
            return null;
        }
        let withTickBox = null;
        for (let i = to - 1; i > from; i--){
            const cell = kids[i];
            if (cell.textContent.trim() === ''){
                continue;
            }
            if (cell.querySelector('input[type=checkbox]') != null){
                withTickBox = withTickBox ?? cell;
                continue;
            }
            return cell;
        }
        return withTickBox;
    }

    // Next to the item name (before the star) when there is a name cell to use, else inside the price box.
    function placeFillButton(span, descHost, moneyGroup){
        if (descHost != null){
            let star = descHost.querySelector('.tmf-fav');
            if (star != null){
                descHost.insertBefore(span, star);
            } else {
                descHost.append(span);
            }
        } else {
            moneyGroup.prepend(span);
        }
    }

    // Re-read a row's item id and, if the row now shows a different item, retarget its star and
    // reset its Fill button (the old fill state described another item).
    function refreshRowItemId(wrapperParent){
        let id = getRowItemId(wrapperParent);
        if (!(id > 0) || parseInt(wrapperParent.dataset.tmfItemId, 10) === id){
            return;
        }
        wrapperParent.dataset.tmfItemId = id;
        wrapperParent.querySelectorAll('.tmf-fav').forEach(function(el){
            el.dataset.tmfItemId = id;
            renderFavIcon(el, getItemState(id));
        });
        let fillBtn = wrapperParent.querySelector('.fmh-button');
        if (fillBtn != null){
            setActionFlag(fillBtn, 'fill');
        }
        if (autoFillActive){
            enqueueFavouriteRow(wrapperParent);
        }
    }

    // Resolve a row's item id from whichever source the page provides: the info button's
    // aria-controls id on Add Items rows, otherwise any item image in the row. The Your Items
    // (view listings) rows don't reliably carry the aria-controls id, and dereferencing the
    // missing button used to throw — killing button injection for the whole row.
    // Always returns a number (or -1): a string id here would make Map keys and `===` checks
    // disagree with the numeric ids used everywhere else.
    function getRowItemId(wrapperParent){
        if (currentPage == pages.AddItems){
            let infoButton = wrapperParent.querySelector('[class^=itemRow___] [type=button][class^=viewInfoButton___]');
            let ariaControls = infoButton != null ? infoButton.getAttribute('aria-controls') : null;
            if (ariaControls != null){
                let itemId = parseInt(getItemIdFromString(ariaControls), 10);
                if (itemId > 0){
                    return itemId;
                }
            }
        }
        let itemImage = wrapperParent.querySelector('[class*=viewInfoButton] img')
            ?? wrapperParent.querySelector('img[src*="/items/"]');
        if (itemImage != null){
            return getItemIdFromImage(itemImage);
        }
        console.error("[FreakyMarketHelper] ItemId not found!");
        return -1;
    }

    // ---- Price sources ---------------------------------------------------------------------
    // A formula names its source inside its bracket: no bracket or [n] is Torn's item market,
    // [market] is Torn's market value, [bazaar...] is weav3r's player-bazaar data.

    function bracketToken(formula){
        let open = formula.indexOf('[');
        if (open == -1){
            return '';
        }
        let close = formula.indexOf(']', open);
        return (close == -1 ? formula.substring(open + 1) : formula.substring(open + 1, close)).trim().toLowerCase();
    }

    function stripDeltaBracket(formula){
        // Trimmed, because Save accepts "-1 [0]" and the delta parser does not allow the space.
        return formula.indexOf('[') == -1 ? formula : formula.substring(0, formula.indexOf('[')).trim();
    }

    // The index of the ) that closes the ( at `open`, or -1 when nothing does.
    function matchingParen(text, open){
        let depth = 0;
        for (let i = open; i < text.length; i++){
            if (text.charAt(i) === '('){
                depth++;
            } else if (text.charAt(i) === ')'){
                depth--;
                if (depth === 0){
                    return i;
                }
            }
        }
        return -1;
    }

    // Split on the separators that belong to this level only: the ones inside a nested
    // min(...)/max(...) belong to that call, not to us.
    function splitTopLevel(body){
        let parts = [];
        let depth = 0;
        let current = '';
        for (let i = 0; i < body.length; i++){
            let ch = body.charAt(i);
            if (ch === '('){
                depth++;
            } else if (ch === ')'){
                depth--;
            } else if ((ch === '|' || ch === ',') && depth <= 0){
                parts.push(current);
                current = '';
                continue;
            }
            current += ch;
        }
        parts.push(current);
        return parts;
    }

    // A setting parses into a tree. A leaf is one formula, {kind:'formula'}; min(...) and
    // max(...) are {kind:'combine'} nodes over the formulas — or over further calls — inside
    // them. "a | b" and "max(a, b)" both mean the highest of a and b; "min(a, b)" means the
    // lowest, to undercut whichever source is cheapest. Calls nest, so a price can be held
    // inside a band: min(max(a, b), c) is never below b and never above c.
    // Nothing here throws on a formula it cannot make sense of — a setting saved before Save
    // started validating them still parses, as the one leaf it will later fail to price.
    function parseSetting(setting){
        return parseExpression(String(setting ?? '').trim(), 'max');
    }

    // One level: the terms between this level's separators, combined by `combine`. A single
    // term needs no node of its own, since the highest — or lowest — of one thing is itself.
    function parseExpression(body, combine){
        let terms = splitTopLevel(body).map(function(term){ return term.trim(); })
            .filter(function(term){ return term !== ''; });
        if (terms.length === 0){
            terms = [body.trim()];
        }
        if (terms.length === 1){
            return parseTerm(terms[0]);
        }
        return {
            kind: 'combine',
            combine: combine,
            children: terms.map(parseTerm)
        };
    }

    // Either a min()/max() call wrapping another expression, or a plain formula.
    function parseTerm(term){
        let open = term.indexOf('(');
        if (open !== -1){
            let name = term.substring(0, open).trim().toLowerCase();
            let close = matchingParen(term, open);
            if ((name === 'min' || name === 'max') && close !== -1 && term.substring(close + 1).trim() === ''){
                return parseExpression(term.substring(open + 1, close), name);
            }
        }
        return { kind: 'formula', formula: term };
    }

    // Every formula in a setting, in the order it was written, whatever it is nested inside.
    function collectFormulas(node){
        if (node.kind === 'formula'){
            return [node.formula];
        }
        let formulas = [];
        for (let i = 0; i < node.children.length; i++){
            formulas = formulas.concat(collectFormulas(node.children[i]));
        }
        return formulas;
    }

    function formulaBranches(setting){
        return collectFormulas(parseSetting(setting));
    }

    // The branch a one-formula decision has to look at: which endpoint to try first, and
    // whether a Torn key is needed at all.
    function firstBranch(setting){
        return formulaBranches(setting)[0];
    }

    // [avg] / [average]: the item market's average sale price (what the market page calls the
    // market price). Distinct from [market], Torn's item "market value" figure.
    function isAverageFormula(formula){
        let token = bracketToken(formula);
        return token === 'avg' || token === 'average';
    }

    function sourceOf(formula){
        let token = bracketToken(formula);
        if (token === 'market'){
            return SOURCE_MARKET_VALUE;
        }
        if (token === 'bazaar' || token.indexOf('bazaar:') == 0){
            return SOURCE_BAZAAR;
        }
        return SOURCE_ITEM_MARKET;
    }

    // What a [bazaar...] formula reads: a listing slot, the bazaar average, or the median listing.
    function bazaarSelector(formula){
        let argument = bracketToken(formula).substring('bazaar'.length).replace(/^:/, '').trim();
        if (argument === 'avg' || argument === 'average'){
            return { kind: 'avg' };
        }
        if (argument === 'median'){
            return { kind: 'median' };
        }
        let slot = parseInt(argument, 10);
        return { kind: 'slot', index: isNaN(slot) ? 0 : slot };
    }

    // True for both the item-market [median] and the bazaar [bazaar:median].
    function isMedianFormula(formula){
        let token = bracketToken(formula);
        return token === 'median' || token === 'bazaar:median';
    }

    // Which listing a slot-based formula wants, for either listing source.
    function listingSlot(formula){
        if (sourceOf(formula) === SOURCE_BAZAAR){
            let selector = bazaarSelector(formula);
            return selector.kind === 'slot' ? selector.index : 0;
        }
        let token = bracketToken(formula);
        let slot = parseInt(token, 10);
        return isNaN(slot) ? 0 : slot;
    }

    // ---- Cross-origin transport -------------------------------------------------------------
    // Torn's CSP and weav3r's CORS headers both police what the page itself issues, so weav3r
    // has to be reached from outside the page. Every userscript manager offers a way to do that;
    // they just disagree on its name. Detection is by typeof so an undeclared name never throws.

    function crossOriginGet(url){
        if (typeof GM_xmlhttpRequest === 'function'){
            return gmGet(GM_xmlhttpRequest, url);
        }
        if (typeof GM !== 'undefined' && GM != null && typeof GM.xmlHttpRequest === 'function'){
            return gmGet(GM.xmlHttpRequest.bind(GM), url);
        }
        // Torn PDA builds before GM_xmlhttpRequest support expose this instead.
        if (typeof PDA_httpGet === 'function'){
            return pdaGet(url);
        }
        return null;
    }

    // The name of the transport a call would use, for error messages that have to distinguish
    // "weav3r said no" from "the browser never let us ask".
    function crossOriginTransport(){
        if (typeof GM_xmlhttpRequest === 'function'){
            return 'GM_xmlhttpRequest';
        }
        if (typeof GM !== 'undefined' && GM != null && typeof GM.xmlHttpRequest === 'function'){
            return 'GM.xmlHttpRequest';
        }
        if (typeof PDA_httpGet === 'function'){
            return 'PDA_httpGet';
        }
        return 'fetch';
    }

    function gmGet(request, url){
        return new Promise(function(resolve, reject){
            request({
                method: 'GET',
                url: url,
                headers: { 'Accept': 'application/json' },
                timeout: WEAV3R_TIMEOUT_MS,
                onload: function(response){
                    resolve({ status: response.status, text: response.responseText ?? '' });
                },
                onerror: function(){ reject(new Error('network error')); },
                onabort: function(){ reject(new Error('aborted')); },
                ontimeout: function(){ reject(new Error('timed out')); }
            });
        });
    }

    // PDA_httpGet resolves to a response whose body is either already a string or behind a
    // text() call, depending on the PDA build; both shapes are normalised here.
    function pdaGet(url){
        return Promise.resolve(PDA_httpGet(url)).then(function(response){
            if (response == null){
                throw new Error('empty PDA response');
            }
            let status = response.status ?? 200;
            if (typeof response.responseText === 'string'){
                return { status: status, text: response.responseText };
            }
            if (typeof response.text === 'function'){
                return Promise.resolve(response.text()).then(function(text){
                    return { status: status, text: String(text ?? '') };
                });
            }
            return { status: status, text: String(response) };
        });
    }

    // One entry point for every weav3r call: the manager's transport when there is one, plain
    // fetch only as a last resort so a manager-less environment still gets to try.
    async function requestJson(url){
        let pending = crossOriginGet(url);
        if (pending == null){
            let fetched = await fetch(url, { headers: { 'Accept': 'application/json' } });
            return { status: fetched.status, ok: fetched.ok, text: await fetched.text() };
        }
        let response = await pending;
        return {
            status: response.status,
            ok: response.status >= 200 && response.status < 300,
            text: response.text
        };
    }

    function parseJsonBody(text){
        try {
            return JSON.parse(text);
        } catch (error) {
            throw new Error('non-JSON response body');
        }
    }

    // A failure on the plain-fetch path means the page, not weav3r, refused the call, and the
    // two need very different fixes — so the message says which one the user is looking at.
    function describeTransportFailure(error){
        let reason = error == null ? 'unknown error' : (error.message ?? String(error));
        if (crossOriginTransport() !== 'fetch'){
            return reason;
        }
        return reason + ' (this userscript manager exposes no cross-origin request API, so the'
            + ' call had to go through the page, where Torn\'s CSP and weav3r\'s CORS policy both'
            + ' apply — update the script in your manager so its GM_xmlhttpRequest grant is'
            + ' picked up)';
    }

    // Shape a weav3r failure like a Torn error payload so one set of handlers covers both.
    // A 429 borrows Torn's rate-limit code, which already drives the Fill All back-off.
    // A failed row on its own tells the user nothing, so the reason is logged and toasted too.
    function weav3rError(status, message){
        let text = "weav3r: " + message;
        console.error("[FreakyMarketHelper] " + text);
        if (Date.now() - lastWeav3rNoticeTs >= WEAV3R_NOTICE_THROTTLE_MS){
            lastWeav3rNoticeTs = Date.now();
            showToast('Bazaar prices unavailable — ' + text);
        }
        return { error: { code: status === 429 ? 5 : -1, error: text } };
    }

    // Like weav3rError, but for failures that say weav3r itself is down (no response, or a 5xx):
    // those are remembered briefly so the rest of a Fill All run fails fast instead of waiting
    // out the timeout once per row. A 429 is left to the rate-limit back-off, and an error
    // payload about one item says nothing about the others, so neither is remembered.
    function weav3rOutage(status, message){
        let result = weav3rError(status, message);
        weav3rFailure = { until: Date.now() + WEAV3R_FAILURE_TTL_MS, message: result.error.error };
        return result;
    }

    async function fetchWeav3rItem(itemId){
        let cached = weav3rItemCache.get(itemId);
        if (cached != null && (Date.now() - cached.ts) < WEAV3R_ITEM_TTL_MS){
            return cached.payload;
        }
        if (weav3rFailure != null && Date.now() < weav3rFailure.until){
            return { error: { code: -1, error: weav3rFailure.message } };
        }
        let payload;
        try {
            let response = await requestJson(weav3rItemUrl.replace("{itemId}", itemId));
            if (!response.ok){
                return response.status >= 500
                    ? weav3rOutage(response.status, "HTTP " + response.status)
                    : weav3rError(response.status, "HTTP " + response.status);
            }
            payload = parseJsonBody(response.text);
        } catch (error) {
            return weav3rOutage(0, describeTransportFailure(error));
        }
        // weav3r reports failures as a bare string, unlike Torn's {code, error} object.
        if (payload == null || payload.error != null){
            return weav3rError(0, payload == null ? "empty response" : String(payload.error));
        }
        weav3rFailure = null;
        weav3rItemCache.set(itemId, { ts: Date.now(), payload: payload });
        return payload;
    }

    // The bulk snapshot carries every item's average at once, so a whole Fill All run on
    // [bazaar:avg] costs a single request instead of one per row.
    async function fetchWeav3rAll(){
        if (weav3rAllCache != null && (Date.now() - weav3rAllCache.ts) < WEAV3R_ALL_TTL_MS){
            return weav3rAllCache.byId;
        }
        let response = await requestJson(weav3rAllUrl);
        if (!response.ok){
            throw new Error("weav3r snapshot HTTP " + response.status);
        }
        let payload = parseJsonBody(response.text);
        let byId = new Map();
        (payload.items ?? []).forEach(function(item){ byId.set(Number(item.item_id), item); });
        weav3rAllCache = { ts: Date.now(), byId: byId };
        return byId;
    }

    // The snapshot has no listings, so only an average request can be served from it; everything
    // else needs the per-item endpoint. A snapshot failure just falls through to that endpoint.
    async function fetchBazaarData(formula, itemId){
        if (bazaarSelector(formula).kind === 'avg'){
            try {
                let row = (await fetchWeav3rAll()).get(Number(itemId));
                if (row != null){
                    return { item_id: itemId, bazaar_average: row.bazaar_average, market_price: row.market_price, listings: [] };
                }
            } catch (error) {
                console.warn("[FreakyMarketHelper] weav3r snapshot unavailable, using the per-item endpoint:", error);
            }
        }
        return fetchWeav3rItem(itemId);
    }

    // How old a listing's last crawler check is, in ms. weav3r is expected to send unix seconds,
    // but a value too large to be seconds is read as milliseconds rather than trusted blindly.
    // A listing with no usable timestamp counts as infinitely old.
    function listingAgeMs(listing){
        let stamp = Number(listing.last_checked);
        if (!isFinite(stamp) || stamp <= 0){
            return Infinity;
        }
        let stampMs = stamp < 1e12 ? stamp * 1000 : stamp;
        return Date.now() - stampMs;
    }

    // Your Torn player id as the page states it, or null when the page does not say.
    function ownPlayerId(){
        let id = NaN;
        try {
            id = Number(JSON.parse(document.getElementById('torn-user').value).id);
        } catch (error) {
            // Not on this page: the script tag below may carry it instead.
        }
        id = id || Number(document.querySelector('script[playerid]')?.getAttribute('playerid'));
        return id > 0 ? id : null;
    }

    // Normalise weav3r listings to the {price, amount} shape GetPrice and the prices popup speak.
    // The sponsored slot goes first — a paid placement must never set your price — then listings
    // far under the average (outliers, not competition) and ones the crawler has not re-confirmed
    // lately, unless dropping the stale ones would leave nothing at all. The result is sorted
    // cheapest-first, because [bazaar] and [bazaar:N] read positions and must not depend on the
    // order weav3r happens to send.
    // Your own bazaar is not competition: undercutting it lowers your price on every update.
    function normaliseBazaarListings(data){
        let ownId = ownPlayerId();
        let floor = data.bazaar_average == null ? 0 : data.bazaar_average * BAZAAR_SANITY_FLOOR_RATIO;
        let usable = (data.listings ?? []).filter(function(listing){
            let price = Number(listing.price);
            return listing.sponsored !== 1 && (ownId == null || Number(listing.player_id) !== ownId) && isFinite(price) && price > 0 && price >= floor;
        });
        let fresh = usable.filter(function(listing){
            return listingAgeMs(listing) <= WEAV3R_STALE_LISTING_MS;
        });
        return (fresh.length > 0 ? fresh : usable).map(function(listing){
            let quantity = Number(listing.quantity);
            return {
                price: Number(listing.price),
                amount: (isFinite(quantity) && quantity > 0) ? Math.floor(quantity) : 1
            };
        }).sort(function(a, b){ return a.price - b.price; });
    }

    // The PDA placeholder is not a key: an un-substituted '###PDA-APIKEY###' would only ever
    // earn a code-2 error from Torn.
    function hasUsableApiKey(){
        return typeof apiKey === 'string' && apiKey.indexOf('PDA-APIKEY') === -1 && apiKey.length === 16;
    }

    // A bazaar-only setup never calls Torn, so it must never be asked for a key. Any other
    // source among the active formulas — including the bare default — still needs one.
    function needsTornApiKey(){
        if (isBazaarPage && dollarBazaar){
            return false;
        }
        return (isBazaarPage ? [bazaarDeltaRaw] : [priceDeltaRaw].concat(Object.values(categoryDeltas))).some(function(setting){
            return formulaBranches(setting).some(function(branch){
                return sourceOf(branch) !== SOURCE_BAZAAR;
            });
        });
    }

    // A hung Torn call would keep its row locked (see performFill). Old webviews lack
    // AbortSignal.timeout and simply go without.
    function tornTimeout(){
        return AbortSignal.timeout?.(15 * 1000);
    }

    function buildTornPriceUrl(source, itemId){
        return (source === SOURCE_MARKET_VALUE ? itemUrl : marketUrlV2)
            .replace("{itemId}", itemId)
            .replace("{apiKey}", apiKey);
    }

    async function fetchForSource(source, formula, itemId){
        if (source === SOURCE_BAZAAR){
            return fetchBazaarData(formula, itemId);
        }
        return fetch(buildTornPriceUrl(source, itemId), { signal: tornTimeout() }).then(response => response.json());
    }

    // Maps a Torn API error payload to the popup-friendly {price, amount:0, status} object,
    // or null when the response carries no error.
    function mapApiError(data){
        if (data.error == null){
            return null;
        }
        switch (data.error.code){
            case 2:
            case 13:
            case 18:
                apiKey = null;
                localStorage.removeItem("freaky-market-helper-apikey");
                console.error("[FreakyMarketHelper] Incorrect Api Key:", data);
                return {"price": 'Wrong API key!', "amount": 0, "status": 'invalid-key'};
            case 5:
                console.warn("[FreakyMarketHelper] API rate limit reached:", data);
                return {"price": 'Rate limited!', "amount": 0, "status": 'rate-limited'};
            case 9:
                console.warn("[FreakyMarketHelper] The API is temporarily disabled, please try again later");
                return {"price": 'API is OFF!', "amount": 0, "status": 'error'};
            default:
                console.error("[FreakyMarketHelper] Error:", data.error.error);
                return {"price": String(data.error.error), "amount": 0, "status": 'error'};
        }
    }

    // Turns a (non-error) response into the price shape consumed by GetPrice:
    // a {price, amount:1} object for a scalar source ([market], [bazaar:avg]), otherwise a
    // listings array. Returns null when a bazaar source has nothing usable, which tells the
    // caller to fall back to the item market.
    function parsePrices(data, itemId, source, formula){
        if (source === SOURCE_MARKET_VALUE){
            let entry = data.items != null ? data.items[itemId] : null;
            let value = entry != null ? Number(entry.market_value) : NaN;
            if (!isFinite(value) || value <= 0){
                return {"price": 'No market value!', "amount": 0, "status": 'error'};
            }
            return {"price": value, "amount": 1, "label": 'Market value'};
        }
        if (source === SOURCE_BAZAAR){
            if (bazaarSelector(formula).kind === 'avg'){
                return data.bazaar_average == null ? null : {"price": data.bazaar_average, "amount": 1, "label": 'Bazaar average'};
            }
            let listings = normaliseBazaarListings(data);
            return listings.length > 0 ? listings : null;
        }
        if (data.itemmarket.listings.length === 0){
            return {"price": 'No listings!', "amount": 0, "status": 'error'};
        }
        if (data.itemmarket.listings[0].price == null){
            console.warn("[FreakyMarketHelper] The API is temporarily disabled, please try again later");
            return {"price": 'API is OFF!', "amount": 0, "status": 'error'};
        }
        // temporary hotfix to avoid wrong prices
        if (data.itemmarket.item.id != itemId){
            return {"price": 'API is BROKEN!', "amount": 0, "status": 'error'};
        }
        // [avg] is the item market's own average sale price. It arrives in the same response as
        // the listings, so it costs no extra request.
        let average = Number(data.itemmarket.item.average_price);
        // Slot formulas ([0], [1]...) count from the cheapest listing, so the order must not
        // depend on how the API happens to send them.
        let listings = data.itemmarket.listings.slice().sort(function(a, b){ return Number(a.price) - Number(b.price); });
        if (isAverageFormula(formula)){
            if (!isFinite(average) || average <= 0){
                return {"price": 'No average price!', "amount": 0, "status": 'error'};
            }
            // The listings ride along so the popup can still show what is on sale.
            return {"price": average, "amount": 1, "label": 'Average sale price', "listings": listings};
        }
        listings.averagePrice = isFinite(average) && average > 0 ? average : null;
        return listings;
    }

    // weav3r carries no item type, so a bazaar response can never teach us a category — the
    // caller keeps its cached guess and re-learns from Torn at the next expiry.
    function readCategoryFromData(data, itemId, source){
        try {
            if (source === SOURCE_MARKET_VALUE){
                return (data.items && data.items[itemId]) ? (data.items[itemId].type ?? null) : null;
            }
            if (source === SOURCE_BAZAAR){
                return null;
            }
            return (data.itemmarket && data.itemmarket.item) ? (data.itemmarket.item.type ?? null) : null;
        } catch (error) {
            return null;
        }
    }

    // Resolve the formula to use for an item: a per-category override (matched on the item's
    // type, case-insensitively) if set, otherwise the global default.
    function getEffectiveDelta(category){
        if (category != null){
            let override = categoryDeltas[String(category).trim().toLowerCase()];
            if (override != null && String(override).trim() !== ''){
                return String(override).trim();
            }
        }
        return priceDeltaRaw;
    }

    // Can a response already fetched for this item answer for this branch too?
    function preloadMatches(preloaded, branch, source){
        if (preloaded == null || preloaded.source !== source){
            return false;
        }
        // The two bazaar reads differ: [bazaar:avg] comes from the bulk snapshot, every other
        // selector from the per-item endpoint, so only a matching kind may reuse a response.
        return source !== SOURCE_BAZAAR ||
            (bazaarSelector(preloaded.formula).kind === 'avg') === (bazaarSelector(branch).kind === 'avg');
    }

    // Price one branch of a setting. `allowFallback` is off while several branches compete:
    // the user has already named their own alternative, so a thin bazaar item should let the
    // next branch answer instead of quietly spending a Torn call on the item market.
    async function priceBranch(branch, itemId, category, preloaded, allowFallback){
        let source = sourceOf(branch);
        let data = preloadMatches(preloaded, branch, source)
            ? preloaded.data
            : await fetchForSource(source, branch, itemId);
        let error = mapApiError(data);
        if (error != null){
            return { prices: error, formula: branch, category: category };
        }
        let prices = parsePrices(data, itemId, source, branch);
        if (prices == null && !allowFallback){
            return { prices: null, formula: branch, category: category };
        }
        return withBazaarFallback(prices, branch, source, itemId, category);
    }

    // What a branch would actually fill, or null when it errored or priced nothing. A formula
    // stored before Save started validating them can still throw here, and that is one dead
    // branch rather than a dead row.
    function branchPrice(result){
        try {
            let price = GetPrice(result.prices, result.formula);
            return typeof price === 'number' && isFinite(price) ? price : null;
        } catch (error) {
            console.warn("[FreakyMarketHelper] Formula '" + result.formula + "' could not be applied:", error);
            return null;
        }
    }

    // Walk the parsed setting and pick the winning branch: the highest under max(), the lowest
    // under min(), with a nested call resolved to its own winner first. `priced` holds what
    // every formula came out at; a formula that priced nothing sits the comparison out, and a
    // call whose every formula priced nothing is null to the level above it.
    function chooseBranch(node, priced){
        if (node.kind === 'formula'){
            let entry = priced.get(node.formula);
            return (entry != null && entry.price != null) ? entry : null;
        }
        let best = null;
        for (let i = 0; i < node.children.length; i++){
            let candidate = chooseBranch(node.children[i], priced);
            if (candidate == null){
                continue;
            }
            if (best == null || (node.combine === 'min' ? candidate.price < best.price : candidate.price > best.price)){
                best = candidate;
            }
        }
        return best;
    }

    // Price every formula in a setting, then let the min()/max() tree pick which one fills. One
    // formula takes exactly the path, and costs exactly the calls, it did before any of this,
    // and a formula written twice in the same setting is still fetched once.
    // A branch that genuinely fails (rate limit, bad key, API error, a thrown exception) fails
    // the whole row. Dropping it would silently turn a floor or ceiling into no floor or
    // ceiling, and would hide rate-limit and key errors from the Fill All back-off. A branch
    // that merely has nothing to say (a thin bazaar item) still just sits the comparison out.
    async function priceSetting(setting, itemId, category, preloaded){
        let root = parseSetting(setting);
        let formulas = collectFormulas(root);
        if (root.kind === 'formula'){
            return priceBranch(root.formula, itemId, category, preloaded, true);
        }
        let priced = new Map();
        for (let i = 0; i < formulas.length; i++){
            if (priced.has(formulas[i])){
                continue;
            }
            let result;
            try {
                result = await priceBranch(formulas[i], itemId, category, preloaded, false);
            } catch (error) {
                console.error("[FreakyMarketHelper] '" + formulas[i] + "' failed for item " + itemId + ":", error);
                return { prices: {"price": 'Failed!', "amount": 0, "status": 'error'}, formula: formulas[i], category: category };
            }
            if (result.prices != null && getPricesStatus(result.prices) !== 'ok'){
                return result;
            }
            let price = branchPrice(result);
            if (price == null){
                console.warn("[FreakyMarketHelper] '" + formulas[i] + "' priced nothing for item " + itemId + ".");
            }
            priced.set(formulas[i], { result: result, price: price });
        }
        let best = chooseBranch(root, priced);
        // Nothing priced: re-run the first formula the ordinary way, so the row reports the same
        // error — and gets the same item-market fallback — as a setting with no pipes at all.
        return best != null ? best.result : priceBranch(formulas[0], itemId, category, preloaded, true);
    }

    // Fetch pricing for an item using the price source its (possibly per-category) formula needs.
    // The item's category is read from the first response and cached; only the first ever fill of
    // an item whose category overrides the source costs a second request.
    // Returns {prices, formula, category} — the category also drives the quantity mode.
    // Note: without a usable Torn API key nothing can teach us an item's category (weav3r has no
    // item types), so per-category price and quantity overrides cannot apply to those items.
    // forManage: re-pricing existing listings (Manage page) always follows the price setting, never
    // the Add Items "$1 mode", which would otherwise turn a whole bazaar into $1 listings.
    async function fetchPricingForItem(itemId, forManage){
        try {
            if (isBazaarPage && dollarBazaar && !forManage){
                return { prices: { price: 1, amount: 1, exact: true }, formula: '[0]', category: null };
            }
            if (isBazaarPage){
                // Bazaar rows use their own price setting and have no item-market categories.
                return await priceSetting(bazaarDeltaRaw, itemId, null, null);
            }
            // No per-category overrides of either kind → category is irrelevant; behave like
            // the default path.
            if (Object.keys(categoryDeltas).length === 0 && !hasCategoryQuantityOverrides()){
                return await priceSetting(priceDeltaRaw, itemId, null, null);
            }

            let cached = getCachedCategory(itemId);
            let expired = cached == null || (Date.now() - cached.ts) > CATEGORY_TTL_MS;
            let guessCategory = cached != null ? cached.type : null;
            // Only the first branch decides which endpoint to try first; the rest are priced
            // once the category is known.
            let guessFormula = firstBranch(getEffectiveDelta(guessCategory));
            // When stale/unknown, force the items endpoint so we definitively re-learn the type even
            // if the chosen source omits it; otherwise guess from the cache to stay 1 call.
            // Without a key that refresh can only fail, and failing it would take a bazaar-only
            // setup down with it — so there we price from the guess and re-learn the type later.
            let firstSource = (expired && hasUsableApiKey()) ? SOURCE_MARKET_VALUE : sourceOf(guessFormula);
            let data = await fetchForSource(firstSource, guessFormula, itemId);
            let error = mapApiError(data);
            if (error != null){
                return { prices: error, formula: guessFormula, category: guessCategory };
            }
            let actualType = readCategoryFromData(data, itemId, firstSource);
            let category = actualType != null ? actualType : guessCategory;
            if (actualType != null && (cached == null || cached.type !== actualType || expired)){
                cacheItemCategory(itemId, actualType);
            }
            return await priceSetting(getEffectiveDelta(category), itemId, category,
                                { source: firstSource, formula: guessFormula, data: data });
        } catch (error) {
            console.error("[FreakyMarketHelper] Error fetching data:", error);
            // The same shape as every other error, so the row shows "Failed!" rather than NaN.
            return { prices: {"price": 'Failed!', "amount": 0, "status": 'error'}, formula: priceDeltaRaw, category: null };
        }
    }

    // A bazaar source weav3r cannot answer for this item falls back to Torn's item market rather
    // than failing the row, so one thin item never stops a Fill All run. The delta carries over;
    // the selector cannot, so the fallback formula is the bare delta.
    async function withBazaarFallback(prices, formula, source, itemId, category){
        if (prices != null){
            return { prices: prices, formula: formula, category: category };
        }
        console.warn("[FreakyMarketHelper] No usable weav3r bazaar price for item " + itemId + "; using the item market.");
        let fallbackFormula = stripDeltaBracket(formula);
        if (!hasUsableApiKey()){
            // A bazaar-only setup was never asked for a key, so there is nothing to fall back
            // with. Say that instead of spending a call on a guaranteed key error.
            // Called for its logging and toast; the row needs the short cell label, not the payload.
            weav3rError(0, "no price for item " + itemId + ", and no API key is set for the item-market fallback");
            return { prices: {"price": 'No bazaar price!', "amount": 0, "status": 'error'}, formula: fallbackFormula, category: category };
        }
        let data = await fetchForSource(SOURCE_ITEM_MARKET, fallbackFormula, itemId);
        let error = mapApiError(data);
        if (error != null){
            return { prices: error, formula: fallbackFormula, category: category };
        }
        return { prices: parsePrices(data, itemId, SOURCE_ITEM_MARKET, fallbackFormula), formula: fallbackFormula, category: category };
    }

    // A listed price is never allowed to reach zero or go negative: "-1" on a $1 item would
    // otherwise fill 0, which Torn rejects.
    // The price is rounded to the chosen step last, after the discount, so the rounding is the
    // only thing that moves the final number.
    function clampPrice(value){
        let price = Math.round(value);
        if (roundingStep > 0){
            let rounder = roundingDir === 'down' ? Math.floor : (roundingDir === 'up' ? Math.ceil : Math.round);
            // A cheap item can round to 0; keep its exact price rather than listing it at $1.
            price = rounder(price / roundingStep) * roundingStep || price;
        }
        return Math.max(1, price);
    }

    // The number a formula's discount is applied to, and what to call it in the popup.
    function getBasePrice(prices, formula){
        if (prices.price !== undefined){
            // A scalar source ([market], [avg], [bazaar:avg]) arrives as one {price, amount} object.
            return { value: Number(prices.price), label: prices.label ?? 'Price' };
        }
        if (isMedianFormula(formula)){
            return { value: getMedianPrice(prices), label: 'Median listing' };
        }
        let slot = Math.min(listingSlot(formula), prices.length - 1);
        return { value: Number(prices[slot].price), label: slot === 0 ? 'Cheapest listing' : 'Listing #' + (slot + 1) };
    }

    function GetPrice(prices, formula){
        if (prices == null){
            return 'No prices loaded';
        }
        // exact: Dollar bazaar's $1, which rounding up would turn into $10, $100 or $1,000.
        if (prices.amount == 0 || prices.exact){
            return prices.price;
        }
        let base = getBasePrice(prices, formula);
        if (!isFinite(base.value)){
            throw new Error('No base price for ' + formula);
        }
        return clampPrice(performOperation(base.value, stripDeltaBracket(formula)));
    }

    // Everything the popup shows about a fill: the formula, what it was applied to, and the result.
    function describeFill(prices, formula){
        try {
            let base = getBasePrice(prices, formula);
            let result = GetPrice(prices, formula);
            return { formula: formula, label: base.label, base: base.value, price: result,
                     average: Array.isArray(prices) ? prices.averagePrice : null };
        } catch (error) {
            return null;
        }
    }

    async function triggerFill(target, itemId){
        let isFill = target.getAttribute('data-action-flag') == 'fill';
        // A manual Fill on an excluded item still fills — the exclusion only governs Fill All —
        // but it says so, so an accidental click on the wrong row is obvious straight away.
        let itemIdNum = parseInt(itemId, 10);
        if (!isNaN(itemIdNum) && excluded.has(itemIdNum) && isFill){
            showToast("Heads up: this item is marked excluded. Filling it anyway because you clicked Fill.");
        }
        if (isFill){
            // Without this a first-time user's single Fill sends the placeholder key to Torn,
            // which answers with a key error. Clearing a row needs no key.
            checkApiKey();
            if (needsTornApiKey() && !hasUsableApiKey()){
                showToast('A public Torn API key is needed for this price source. Add one in Settings.');
                return;
            }
        }
        await performFill(target, itemId, true);
    }

    function hasCategoryQuantityOverrides(){
        return Object.keys(categoryQuantities).length > 0;
    }

    function isMaxQuantityMode(mode){
        let normalised = String(mode ?? 'max').trim().toLowerCase();
        return normalised === '' || normalised === 'max';
    }

    // Only "max-N" needs to know how many of the item you actually own.
    function needsRowMaximum(mode){
        return /^max\s*-\s*\d+$/.test(String(mode ?? '').trim().toLowerCase());
    }

    function isKnownQuantityMode(mode){
        let normalised = String(mode ?? '').trim().toLowerCase();
        return isMaxQuantityMode(normalised) || normalised === 'skip' || normalised === 'none' ||
            /^\d+$/.test(normalised) || needsRowMaximum(normalised);
    }

    // True for the modes that never list anything, whatever the row holds.
    function isSkipQuantityMode(mode){
        let normalised = String(mode ?? '').trim().toLowerCase();
        return normalised === 'skip' || normalised === 'none' || /^0+$/.test(normalised);
    }

    // Resolve a quantity mode against a row's maximum. Returns a positive integer to list, or
    // null when the row should be left completely untouched ("keep them all").
    // Accepted syntax: "max", "max-N", a plain number, and "skip"/"none"/"0".
    function resolveQuantity(maxQuantity, mode){
        let normalised = String(mode ?? 'max').trim().toLowerCase();
        let fixed = normalised.match(/^(\d+)$/);
        let maxMinus = normalised.match(/^max\s*-\s*(\d+)$/);
        if (normalised === 'skip' || normalised === 'none' || (fixed && parseInt(fixed[1], 10) === 0)){
            return null;
        }
        if (fixed){
            // A fixed amount doesn't need the row's maximum — Torn clamps anything too large.
            let wanted = parseInt(fixed[1], 10);
            return maxQuantity != null ? Math.min(wanted, maxQuantity) : wanted;
        }
        if (maxMinus){
            if (maxQuantity == null){
                console.warn("[FreakyMarketHelper] Row quantity unknown — leaving the row alone rather than risk listing a kept copy.");
                return null;
            }
            let wanted = maxQuantity - parseInt(maxMinus[1], 10);
            return wanted > 0 ? wanted : null;
        }
        if (!isMaxQuantityMode(normalised)){
            console.warn("[FreakyMarketHelper] Unrecognised quantity mode '" + mode + "', using max.");
        }
        return maxQuantity;
    }

    // Same lookup as getEffectiveDelta, for the quantity mode.
    function getEffectiveQuantity(category){
        if (category != null){
            let override = categoryQuantities[String(category).trim().toLowerCase()];
            if (override != null && String(override).trim() !== ''){
                return String(override).trim();
            }
        }
        return quantityModeRaw;
    }

    // Decide, before any price is fetched, that a Fill will list nothing, so a "skip" category
    // does not spend an API call on a price it will never use. Only done when the mode is
    // certain: an item whose category is not cached yet, with per-category quantity overrides
    // in play, might resolve to a different mode, so it goes through the normal path.
    // A quantity the user typed themselves still wins over the mode, as it does in applyQuantity.
    function shouldSkipBeforePricing(target, itemId){
        if (getCurrentPage() !== pages.AddItems){
            return false;
        }
        let cached = getCachedCategory(itemId);
        if (cached == null && hasCategoryQuantityOverrides()){
            return false;
        }
        let mode = getEffectiveQuantity(cached != null ? cached.type : null);
        if (!isSkipQuantityMode(mode)){
            return false;
        }
        let parentRow = findInfoRow(target);
        if (parentRow != null){
            let amountInput = rowAmountInputs(parentRow)[0] ?? null;
            if (amountInput != null && amountInput.value.length !== 0 && parseInt(amountInput.value) >= 1){
                return false;
            }
        }
        return true;
    }

    function setQuantityInputs(inputs, value){
        inputs.forEach(x => { x.value = value; });
        // The native-setter route, so React notices on pages (the bazaar) that need it.
        setReactValue(inputs[0], value);
    }

    // Waits two frames for Torn to react, but never longer than a short timeout: in a
    // background tab requestAnimationFrame does not fire, and an await on it alone would hang.
    function nextFrame(){
        return new Promise(function(resolve){
            let done = false;
            let finish = function(){
                if (!done){
                    done = true;
                    resolve();
                }
            };
            requestAnimationFrame(function(){ requestAnimationFrame(finish); });
            setTimeout(finish, 150);
        });
    }

    // Torn clamps the amount input to however many of the item you own, so writing an absurd
    // value and reading it back is the most reliable way to learn the row's maximum. Falls back
    // to the "xN" count in the row's own text if the clamp doesn't materialise.
    async function discoverMaxQuantity(quantityInputs, parentRow){
        setQuantityInputs(quantityInputs, Number.MAX_SAFE_INTEGER);
        await nextFrame();
        let clamped = parseInt(String(quantityInputs[0].value).replace(/[^\d]/g, ''), 10);
        setQuantityInputs(quantityInputs, '');
        if (!isNaN(clamped) && clamped > 0 && clamped < Number.MAX_SAFE_INTEGER){
            return clamped;
        }
        let match = String(parentRow.textContent).match(/\bx\s?(\d[\d,]*)/i);
        if (match != null){
            let parsed = parseInt(match[1].replace(/,/g, ''), 10);
            if (!isNaN(parsed) && parsed > 0){
                return parsed;
            }
        }
        console.warn("[FreakyMarketHelper] Row maximum quantity could not be determined.");
        return null;
    }

    // Add Items rows only. Returns 'ok' once the row's amount is settled, or 'skipped' when the
    // quantity mode resolves to nothing to list — in which case the row is left untouched.
    async function applyQuantity(target, action, category, isAuto){
        let parentRow = findInfoRow(target);
        if (parentRow == null){
            return 'ok';
        }
        let mode = getEffectiveQuantity(category);
        let quantityInputs = rowAmountInputs(parentRow);
        if (isBazaarPage && parentRow.classList.contains('tmf-bz-row')){
            return applyBazaarQuantity(parentRow, quantityInputs, action, mode, isAuto);
        }
        if (quantityInputs.length === 0){
            // Single-copy rows (most clothing) carry a checkbox instead of an amount input,
            // so their maximum is 1 by definition.
            let checkbox = parentRow.querySelector('[class^=checkboxWrapper___] > [class^=checkboxContainer___] [type=checkbox]');
            if (checkbox == null){
                return 'ok';
            }
            if (action == 'fill'){
                if (resolveQuantity(1, mode) === null){
                    reportSkipped(mode, 1, isAuto);
                    return 'skipped';
                }
                if (!checkbox.checked){
                    hintTickBox();
                }
            } else if (checkbox.checked){
                hintTickBox();
            }
            return 'ok';
        }

        let hasUserAmount = quantityInputs[0].value.length !== 0 && parseInt(quantityInputs[0].value) >= 1;
        if (action == 'clear'){
            setQuantityInputs(quantityInputs, hasUserAmount ? '' : 0);
            return 'ok';
        }
        if (hasUserAmount){
            // An amount the user typed themselves wins over any quantity mode.
            quantityInputs[0].dispatchEvent(new Event("input", {bubbles: true}));
            return 'ok';
        }
        if (isMaxQuantityMode(mode) || !isKnownQuantityMode(mode)){
            // Unparseable modes fall back to "max" rather than silently listing nothing.
            if (!isKnownQuantityMode(mode)){
                console.warn("[FreakyMarketHelper] Unrecognised quantity mode '" + mode + "', using max.");
            }
            setQuantityInputs(quantityInputs, Number.MAX_SAFE_INTEGER); // Torn clamps it to what you own
            return 'ok';
        }
        let maxQuantity = needsRowMaximum(mode) ? await discoverMaxQuantity(quantityInputs, parentRow) : null;
        let resolved = resolveQuantity(maxQuantity, mode);
        if (resolved === null){
            setQuantityInputs(quantityInputs, '');
            reportSkipped(mode, maxQuantity, isAuto);
            return 'skipped';
        }
        setQuantityInputs(quantityInputs, resolved);
        return 'ok';
    }

    // Torn can redraw a row right after we write to it (for instance when its description opens),
    // wiping the amount we just set. Look again once things have settled and, if the amount or the
    // tick is gone, apply the quantity once more.
    async function confirmQuantity(target, itemId, action, category, isAuto){
        await sleep(250);
        let row = findInfoRow(target);
        if (row == null || rowMoved(target, itemId) || row.classList.contains('tmf-bz-row')){
            return;
        }
        let inputs = rowAmountInputs(row);
        let lost;
        if (inputs.length > 0){
            lost = String(inputs[0].value).replace(/[^\d]/g, '') === '' || parseInt(inputs[0].value, 10) < 1;
        } else {
            let checkbox = row.querySelector('[class^=checkboxWrapper___] > [class^=checkboxContainer___] [type=checkbox]');
            lost = checkbox != null && !checkbox.checked;
        }
        // No price means the row was cleared meanwhile: an amount alone is Torn's "Missing price".
        if (lost && rowSnapshot(findRowWrapper(target))?.hasPrice){
            await applyQuantity(target, action, category, isAuto);
        }
    }

    function reportSkipped(mode, maxQuantity, isAuto){
        let modeLabel = String(mode ?? 'max').trim();
        console.info("[FreakyMarketHelper] Row left untouched — quantity mode '" + modeLabel +
                     "' lists nothing out of " + (maxQuantity ?? "an unknown number") + ".");
        if (!isAuto){
            showToast(maxQuantity != null
                ? "Nothing listed — quantity mode \"" + modeLabel + "\" keeps all " + maxQuantity + " of this item."
                : "Nothing listed — quantity mode \"" + modeLabel + "\" keeps this item.");
        }
    }

    // showPopup=false is the auto-fill path: no prices popup, no input changes on
    // API errors. Returns "ok" | "skipped" | "rate-limited" | "invalid-key" | "error".
    // item id -> shop name: by id where the shop's stock list gave one, otherwise by matching the
    // wiki's item names against the names in Torn's own item list.
    function buildNpcShopMap(items){
        let simple = function(text){ return String(text).toLowerCase().replace(/[^a-z0-9]/g, ''); };
        let map = {};
        Object.keys(NPC_SHOP_IDS).forEach(function(shop){
            NPC_SHOP_IDS[shop].forEach(function(id){
                if (map[id] == null){
                    map[id] = shop;
                }
            });
        });
        let byName = {};
        Object.keys(NPC_SHOP_NAMES).forEach(function(shop){
            NPC_SHOP_NAMES[shop].forEach(function(name){
                if (byName[simple(name)] == null){
                    byName[simple(name)] = shop;
                }
            });
        });
        Object.keys(items).forEach(function(id){
            let shop = items[id] != null ? byName[simple(items[id].name ?? '')] : null;
            if (shop != null && map[id] == null){
                map[id] = shop;
            }
        });
        Object.keys(items).forEach(function(id){
            let entry = items[id];
            if (map[id] == null && entry != null && Number(entry.sell_price) > 0 && NPC_SHOP_BY_TYPE[entry.type] != null
                && (entry.type !== 'Jewelry' || Number(entry.buy_price) > 0)){
                map[id] = NPC_SHOP_BY_TYPE[entry.type];
            }
        });
        return map;
    }

    // The NPC shop known to deal in an item, or null.
    function npcShopSync(itemId){
        return (npcPrices != null && npcPrices.shops != null) ? (npcPrices.shops[itemId] ?? null) : null;
    }

    // The cached NPC sell price for an item, or null when it is not known (yet).
    function npcSellPriceSync(itemId){
        if (npcPrices == null){
            return null;
        }
        let value = Number(npcPrices.prices[itemId]);
        return isFinite(value) ? value : null;
    }

    // Make sure the NPC price list is loaded (one request, then 14 days of reuse). Never throws.
    async function ensureNpcPrices(){
        if (npcPrices != null && (Date.now() - npcPrices.ts) < NPC_PRICES_TTL_MS){
            return;
        }
        if (!hasUsableApiKey() || (Date.now() - npcFailedAt) < NPC_RETRY_MS){
            return;
        }
        if (npcLoading == null){
            npcLoading = (async function(){
                try {
                    let data = await fetch(npcItemsUrl.replace("{apiKey}", apiKey), { signal: tornTimeout() }).then(response => response.json());
                    if (data.error != null || data.items == null){
                        npcFailedAt = Date.now();
                        return;
                    }
                    let prices = {};
                    Object.keys(data.items).forEach(function(id){
                        let value = Number(data.items[id].sell_price);
                        if (isFinite(value)){
                            prices[id] = value;
                        }
                    });
                    npcPrices = { ts: Date.now(), prices: prices, shops: buildNpcShopMap(data.items) };
                    try {
                        localStorage.setItem(NPC_PRICES_KEY, JSON.stringify(npcPrices));
                    } catch (error) {
                        // Storage full or blocked: the list still serves this page load.
                    }
                } catch (error) {
                    console.warn("[FreakyMarketHelper] NPC price list unavailable:", error);
                    npcFailedAt = Date.now();
                } finally {
                    npcLoading = null;
                }
            })();
        }
        await npcLoading;
    }

    // Take the amber warning off a row's Fill button and price box.
    function clearNpcMarks(row){
        if (row == null){
            return;
        }
        row.querySelectorAll('.tmf-npc').forEach(function(el){
            el.classList.remove('tmf-npc');
            el.removeAttribute('title');
        });
    }

    // Warn when a Torn shop would pay more for the item than this listing nets after tax. The
    // Fill button and price box turn amber with the numbers on hover, and a manual fill also says
    // it in a toast. Returns the figures when the warning applies, otherwise null.
    async function checkNpcPrice(row, itemId, price, quiet){
        clearNpcMarks(row);
        if (!npcWarnOn || row == null){
            return null;
        }
        await ensureNpcPrices();
        let npc = npcSellPriceSync(itemId);
        let net = price * marketTaxFactor;
        if (npc == null || !(npc > 0) || !(npc > net)){
            return null;
        }
        let shop = npcShopSync(itemId);
        let text = 'NPC ' + (shop != null ? shop + ' ' : '') + 'pays ' + money(npc);
        let button = row.querySelector('.fmh-button');
        if (button != null){
            button.classList.add('tmf-npc');
            button.title = text;
        }
        row.querySelectorAll('.input-money:not([type=hidden])').forEach(function(input){
            if (input.closest('[class*=removeAmountInput]') == null){
                input.classList.add('tmf-npc');
                input.title = text;
            }
        });
        if (!quiet){
            showToast(text);
        }
        return { npc: npc, net: net, price: price };
    }

    // True when Torn has removed the row or reused it for another item since the wait began.
    function rowMoved(target, itemId){
        let row = findRowWrapper(target);
        let id = row != null ? getRowItemId(row) : -1;
        return !target.isConnected || (id > 0 && id !== parseInt(itemId, 10));
    }

    // One fill or clear per row at a time: overlapping ones leave an amount without a price.
    async function performFill(target, itemId, showPopup){
        if (target.dataset.tmfBusy != null){
            if (showPopup){
                showToast('Still working on this row.');
            }
            return 'busy';
        }
        let row = findRowWrapper(target);
        if (row != null && target.getAttribute('data-action-flag') === 'fill' && isEquippedRow(row)){
            if (showPopup){
                showToast('This item is equipped. Take it off first to list it.');
            }
            return 'skipped';
        }
        target.dataset.tmfBusy = '1';
        try {
            return await fillRow(target, itemId, showPopup);
        } finally {
            delete target.dataset.tmfBusy;
        }
    }

    async function fillRow(target, itemId, showPopup){
        // The price boxes: inside the button's own price group, or, when the button sits beside the
        // item name (bazaar Manage), the ones in its row.
        let priceGroup = target.closest('.input-money-group');
        let priceRow = findRowWrapper(target);
        let priceInputs = (priceGroup ?? priceRow ?? target.parentNode).querySelectorAll('input.input-money');
        let action = target.getAttribute('data-action-flag');
        // Bazaar Manage: the button is an "Update" that re-prices on every click and never flips
        // to Clear (see updateManageRow).
        if (isBazaarPage && getCurrentPage() === pages.ViewItems){
            return await updateManageRow(findRowWrapper(target), itemId, !showPopup);
        }

        // Clearing needs no prices at all: no request, no popup, just empty the row.
        if (action !== 'fill'){
            if (getCurrentPage() == pages.AddItems){
                await applyQuantity(target, action, null, !showPopup);
            }
            switchActionFlag(target);
            clearNpcMarks(priceRow);
            priceInputs.forEach(x => {x.value = ''});
            priceInputs[0].dispatchEvent(new Event("input", {bubbles: true}));
            if (getCurrentPage() == pages.AddItems){
                removeListing(itemId);
            }
            return 'ok';
        }

        // A "skip" quantity mode lists nothing, so don't pay for a price it won't use.
        if (shouldSkipBeforePricing(target, itemId)){
            let cached = getCachedCategory(itemId);
            reportSkipped(getEffectiveQuantity(cached != null ? cached.type : null), null, !showPopup);
            return 'skipped';
        }

        let priceBefore = priceInputs[0].value;
        let pricing = await fetchPricingForItem(itemId);
        let prices = pricing.prices;
        let status = getPricesStatus(prices);

        // No popup any more: a manual Fill reports its outcome in a short toast instead.
        if (showPopup && status !== 'ok') {
            showToast(prices != null && prices.price != null ? String(prices.price) : 'Could not price this item.');
        }
        if (status !== 'ok') {
            // Leave the row untouched on any failure — manual or auto. Writing the error text
            // into the inputs and flipping the button to "clear" would make the next click wipe
            // the row instead of retrying. The toast (manual path) shows the reason.
            return status;
        }

        if (rowMoved(target, itemId) || priceInputs[0].value !== priceBefore){
            if (showPopup){
                showToast('This row changed while its price was loading, so it was left alone.');
            }
            return 'error';
        }
        // Before the amount is written, so a formula that fails cannot leave an amount without a price.
        let price = GetPrice(prices, pricing.formula);

        // Quantity/checkbox handling only exists on the Add Items page. Your Items (view
        // listings) rows carry a remove-amount input instead — touching it would be wrong,
        // and the missing containers used to throw and abort the Fill All loop.
        let quantityApplied = false;
        if (getCurrentPage() == pages.AddItems){
            let quantityStatus = await applyQuantity(target, action, pricing.category, !showPopup);
            if (quantityStatus === 'skipped'){
                // Nothing is being listed, so leave the price (and the button state) alone.
                return 'skipped';
            }
            quantityApplied = true;
            if (rowMoved(target, itemId)){
                return 'error';
            }
        }

        switchActionFlag(target);
        priceInputs.forEach(x => {x.value = price});
        priceInputs[0].dispatchEvent(new Event("input", {bubbles: true}));
        await checkNpcPrice(priceRow ?? target, itemId, price, !showPopup);
        if (quantityApplied){
            await confirmQuantity(target, itemId, action, pricing.category, !showPopup);
        }
        if (getCurrentPage() == pages.AddItems){
            await recordListing(target, itemId, price, describeFill(prices, pricing.formula));
        }
        return status;
    }

    function getPricesStatus(prices){
        if (Array.isArray(prices)){
            return 'ok';
        }
        if (prices != null && typeof prices === 'object'){
            return prices.amount === 0 ? (prices.status ?? 'error') : 'ok';
        }
        return 'error'; // anything unexpected
    }

    function getItemIdFromString(string){
        const match = string.match(/-(\d+)-/);
        if (match) {
            const number = match[1];
            return number;
        } else {
            console.error("[FreakyMarketHelper] ItemId not found!");
            return -1;
        }
    }

    function getItemIdFromImage(image){
        let numberPattern = /\/(\d+)\//;
        let match = image.src.match(numberPattern);
        if (match) {
            return parseInt(match[1], 10);
        } else {
            console.error("[FreakyMarketHelper] ItemId not found!");
            return -1;
        }
    }

    function setActionFlag(target, flag){
        target.setAttribute('data-action-flag', flag);
        // The row's select box mirrors the state: ticked while the row is filled.
        let rowWrapper = findRowWrapper(target);
        let selectBox = rowWrapper != null ? rowWrapper.querySelector('.tmf-select') : null;
        if (selectBox != null){
            selectBox.classList.toggle('tmf-select--on', flag === 'clear');
        }
        let button = target.querySelector('input.fmh-btn');
        let manage = isBazaarPage && getCurrentPage() === pages.ViewItems;
        if (button != null){
            button.value = flag === 'clear' ? 'Clear' : (manage ? 'Update' : 'Fill');
        }
        refreshSelectAllLabel();
    }

    function switchActionFlag(target){
        setActionFlag(target, target.getAttribute('data-action-flag') === 'fill' ? 'clear' : 'fill');
    }

    // A bazaar row is whatever scanBazaarRows marked as one; on the Item Market it is Torn's own
    // wrapper classes. Both pages share the rest of the fill code through these helpers.
    function findRowWrapper(element){
        return findParentByCondition(element, (el) => String(el.className).indexOf('itemRowWrapper___') > -1 || (el.classList != null && el.classList.contains('tmf-bz-row')));
    }

    function findInfoRow(element){
        return findParentByCondition(element, (el) => String(el.className).indexOf('info___') > -1 || (el.classList != null && el.classList.contains('tmf-bz-row')));
    }

    // The row's amount box: Torn's money-style input on the Item Market, a plain text box on the bazaar.
    function rowAmountInputs(row){
        return Array.from(row.querySelectorAll('[class^=amountInputWrapper___] .input-money-group > .input-money, .amount .clear-all:not([type=hidden])'));
    }

    function findParentByCondition(element, conditionFn){
        let currentElement = element;
        while (currentElement !== null) {
            if (conditionFn(currentElement)) {
                return currentElement;
            }
            currentElement = currentElement.parentElement;
        }
        return null;
    }

    // Third-party text (weav3r error strings, listing fields) ends up in innerHTML on a Torn
    // page; it is escaped first so a malformed or hostile response cannot inject markup.
    function escapeHtml(value){
        return String(value ?? '').replace(/[&<>"']/g, function(ch){
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
        });
    }

    function loadFavourites(){
        try {
            let stored = JSON.parse(localStorage.getItem(favouritesStorageKey) ?? "[]");
            return new Set(Array.isArray(stored) ? stored : []);
        } catch (error) {
            console.error("[FreakyMarketHelper] Failed to load favourites:", error);
            return new Set();
        }
    }

    function saveFavourites(){
        localStorage.setItem(favouritesStorageKey, JSON.stringify([...favourites]));
    }

    function loadExcluded(){
        try {
            let stored = JSON.parse(localStorage.getItem(excludedStorageKey) ?? "[]");
            return new Set(Array.isArray(stored) ? stored : []);
        } catch (error) {
            console.error("[FreakyMarketHelper] Failed to load excluded items:", error);
            return new Set();
        }
    }

    function saveExcluded(){
        localStorage.setItem(excludedStorageKey, JSON.stringify([...excluded]));
    }

    function getItemState(itemId){
        if (excluded.has(itemId)) {
            return 'excluded';
        }
        return favourites.has(itemId) ? 'favourite' : 'neutral';
    }

    // neutral → favourite → excluded → neutral. The three states are mutually exclusive.
    function cycleItemState(itemId){
        switch (getItemState(itemId)) {
            case 'neutral':
                favourites.add(itemId);
                break;
            case 'favourite':
                favourites.delete(itemId);
                excluded.add(itemId);
                break;
            default:
                excluded.delete(itemId);
                break;
        }
        saveFavourites();
        saveExcluded();
        let state = getItemState(itemId);
        document.querySelectorAll('.tmf-fav[data-tmf-item-id="' + itemId + '"]').forEach(function(el){
            renderFavIcon(el, state);
        });
    }

    function renderFavIcon(el, state){
        el.innerHTML = svgIcon(state === 'excluded' ? 'ban' : 'star');
        el.classList.toggle('tmf-fav--on', state === 'favourite');
        el.classList.toggle('tmf-fav--off', state === 'excluded');
        el.title = state === 'favourite'
            ? 'Favourite — filled by Fill All. Click to exclude.'
            : (state === 'excluded'
               ? 'Excluded — never filled by Fill All, and a manual Fill warns first. Click to reset.'
               : 'Click to mark as a favourite (used by Fill All).');
    }

    function loadFillAllState(){
        try {
            let raw = localStorage.getItem(fillAllStateKey);
            if (!raw) {
                return null;
            }
            let parsed = JSON.parse(raw);
            if (parsed && typeof parsed.left === 'number' && typeof parsed.top === 'number') {
                return parsed;
            }
        } catch (error) {
            console.error("[FreakyMarketHelper] Failed to load Fill All position:", error);
        }
        return null;
    }

    function saveFillAllState(){
        localStorage.setItem(fillAllStateKey, JSON.stringify(fillAllState));
    }

    function setBarLeftTop(bar, left, top){
        bar.style.right = 'auto';
        bar.style.bottom = 'auto';
        bar.style.left = left + 'px';
        bar.style.top = top + 'px';
    }

    // Clamp the bar's top-left so it stays fully on-screen with a small margin.
    function clampBarLeftTop(bar, left, top){
        let maxLeft = Math.max(FILLALL_VIEWPORT_MARGIN_PX, window.innerWidth - bar.offsetWidth - FILLALL_VIEWPORT_MARGIN_PX);
        let maxTop = Math.max(FILLALL_VIEWPORT_MARGIN_PX, window.innerHeight - bar.offsetHeight - FILLALL_VIEWPORT_MARGIN_PX);
        return {
            left: Math.min(Math.max(FILLALL_VIEWPORT_MARGIN_PX, left), maxLeft),
            top: Math.min(Math.max(FILLALL_VIEWPORT_MARGIN_PX, top), maxTop)
        };
    }

    // Shows the collapsed FMH button at a remembered spot: { edge: 'left' | 'right' | null, left, top }.
    // With an edge it is a half circle fixed to that side; without one it floats as a full circle.
    function showBubble(bar, spot){
        bar.classList.add('tmf-fillall-bar--min');
        bar.classList.toggle('tmf-fillall-bar--dock-left', spot.edge === 'left');
        bar.classList.toggle('tmf-fillall-bar--dock-right', spot.edge === 'right');
        let clamped = clampBarLeftTop(bar, spot.left, spot.top);
        setBarLeftTop(bar, spot.edge === 'left' ? 0 : clamped.left, clamped.top);
        if (spot.edge === 'right') {
            bar.style.left = 'auto';
            bar.style.right = '0';
        }
    }

    function showPanel(bar, left, top){
        bar.classList.remove('tmf-fillall-bar--min', 'tmf-fillall-bar--dock-left', 'tmf-fillall-bar--dock-right');
        let clamped = clampBarLeftTop(bar, left, top);
        setBarLeftTop(bar, clamped.left, clamped.top);
        return clamped;
    }

    // The side of the screen a box is closer to.
    function nearerSide(rect){
        return rect.left + rect.width / 2 < window.innerWidth / 2 ? 'left' : 'right';
    }

    // Re-apply the persisted position/collapsed state. Safe to call again on resize.
    function applyFillAllState(bar){
        if (fillAllState == null) {
            return; // never moved — keep the default CSS anchor (bottom-right)
        }
        if (!fillAllState.minimised) {
            showPanel(bar, fillAllState.left, fillAllState.top);
            return;
        }
        if (fillAllState.bubble == null) {
            // Saved by a version whose collapsed panel was a full title bar: move it to the nearer side.
            let edge = fillAllState.edge === 'left' || fillAllState.edge === 'right'
                ? fillAllState.edge
                : nearerSide({ left: fillAllState.left, width: 194 });
            fillAllState.bubble = { edge: edge, left: fillAllState.left, top: fillAllState.top };
            saveFillAllState();
        }
        showBubble(bar, fillAllState.bubble);
    }

    // Open the panel next to where the FMH button sits, and remember that spot for closing it again.
    function expandFillAllBar(bar){
        let r = bar.getBoundingClientRect();
        let bubble = fillAllState != null ? fillAllState.bubble : null;
        let at = showPanel(bar, r.left, r.top);
        fillAllState = { left: at.left, top: at.top, minimised: false, bubble: bubble };
        saveFillAllState();
    }

    // Collapse into the FMH button: back where it was last, or on the nearer side the first time.
    function collapseFillAllBar(bar){
        let r = bar.getBoundingClientRect();
        let bubble = (fillAllState != null ? fillAllState.bubble : null) ?? { edge: nearerSide(r), left: r.left, top: r.top };
        fillAllState = { left: r.left, top: r.top, minimised: true, bubble: bubble };
        showBubble(bar, bubble);
        saveFillAllState();
    }

    // End of a drag. The FMH button attaches to a side when dropped near it and floats elsewhere.
    // The open panel stays open, unless it was pushed past a side of the screen.
    function finishFillAllDrag(bar){
        bar.classList.remove('tmf-fillall-bar--dragging');
        let r = bar.getBoundingClientRect();
        let fromRight = window.innerWidth - r.right;
        if (bar.classList.contains('tmf-fillall-bar--min')) {
            let edge = Math.min(r.left, fromRight) <= FILLALL_EDGE_SNAP_PX ? nearerSide(r) : null;
            let bubble = { edge: edge, left: r.left, top: r.top };
            showBubble(bar, bubble);
            fillAllState = { left: r.left, top: r.top, minimised: true, bubble: bubble };
        } else if (Math.min(r.left, fromRight) < -FILLALL_EDGE_SNAP_PX) {
            let bubble = { edge: r.left < 0 ? 'left' : 'right', left: r.left, top: r.top };
            showBubble(bar, bubble);
            fillAllState = { left: r.left, top: r.top, minimised: true, bubble: bubble };
        } else {
            let at = showPanel(bar, r.left, r.top);
            // Moved by hand: the next collapse goes to the side nearest the new place.
            fillAllState = { left: at.left, top: at.top, minimised: false, bubble: null };
        }
        saveFillAllState();
    }

    // Drag by the title or the FMH button (the body scrolls instead), with click/drag disambiguation: a clean tap still triggers the button
    // it landed on (or expands a minimised bar), while a drag moves the bar and suppresses the
    // trailing click.
    function attachFillAllDrag(bar){
        let startX = 0, startY = 0, baseLeft = 0, baseTop = 0;
        let candidate = false, dragging = false, suppressClick = false;

        let startTarget = null;
        function begin(clientX, clientY, target){
            if (target != null && target.closest && target.closest('.tmf-fillall-body')) {
                return;
            }
            startTarget = target || null;
            candidate = true;
            dragging = false;
            let r = bar.getBoundingClientRect();
            baseLeft = r.left;
            baseTop = r.top;
            startX = clientX;
            startY = clientY;
        }
        function move(clientX, clientY){
            if (!candidate) {
                return;
            }
            let dx = clientX - startX, dy = clientY - startY;
            if (!dragging) {
                if (Math.abs(dx) + Math.abs(dy) < FILLALL_DRAG_THRESHOLD_PX) {
                    return;
                }
                dragging = true;
                bar.classList.add('tmf-fillall-bar--dragging');
                if (bar.classList.contains('tmf-fillall-bar--min')) {
                    // Pulled off the side: a full circle again, centred under the finger.
                    bar.classList.remove('tmf-fillall-bar--dock-left', 'tmf-fillall-bar--dock-right');
                    baseLeft = startX - bar.offsetWidth / 2;
                    baseTop = startY - bar.offsetHeight / 2;
                }
            }
            setBarLeftTop(bar, baseLeft + dx, baseTop + dy);
        }
        // Returns true when the press opened or closed the panel.
        function end(){
            if (!candidate) {
                return false;
            }
            candidate = false;
            if (dragging) {
                dragging = false;
                suppressClick = true;
                finishFillAllDrag(bar);
                // The click that follows a drag arrives right after this event. If none ever does
                // (a touch drag, or a mouse released outside the bar) the flag must not linger
                // and swallow the next genuine tap.
                setTimeout(function(){ suppressClick = false; }, 50);
            } else if (bar.classList.contains('tmf-fillall-bar--min')) {
                expandFillAllBar(bar);
                return true;
            } else if (startTarget != null && startTarget.closest && startTarget.closest('.tmf-fillall-head')) {
                collapseFillAllBar(bar);
                return true;
            }
            return false;
        }

        // A phone follows every tap with emulated mouse events. Without this the tap toggled the
        // panel on the touch and again on the emulated mouse press, so it never seemed to open or close.
        let lastTouchAt = 0;
        bar.addEventListener('mousedown', function(e){
            if (Date.now() - lastTouchAt < 1000) {
                return;
            }
            begin(e.clientX, e.clientY, e.target);
        });
        document.addEventListener('mousemove', function(e){ if (candidate) { move(e.clientX, e.clientY); } });
        document.addEventListener('mouseup', end);

        bar.addEventListener('touchstart', function(e){ lastTouchAt = Date.now(); let t = e.touches[0]; begin(t.clientX, t.clientY, e.target); }, { passive: true });
        document.addEventListener('touchmove', function(e){
            if (!candidate) {
                return;
            }
            let t = e.touches[0];
            move(t.clientX, t.clientY);
            if (dragging) {
                e.preventDefault(); // stop the page scrolling while dragging
            }
        }, { passive: false });
        document.addEventListener('touchend', function(e){
            lastTouchAt = Date.now();
            // The panel has just changed under the finger: without this the tap's own click would
            // land on whatever is there now (a panel button, or a Torn row behind it).
            if (end() && e.cancelable) {
                e.preventDefault();
            }
        }, { passive: false });
        document.addEventListener('touchcancel', function(){ lastTouchAt = Date.now(); if (dragging) { end(); } else { candidate = false; } });

        // Capture-phase on the bar itself: runs before any child's own click handler, so the
        // click that follows a drag never reaches Fill All or the settings cog. Listening on the
        // bar (rather than each button) also clears the flag when a drag ends on the grip.
        bar.addEventListener('click', function(e){
            if (suppressClick) {
                suppressClick = false;
                e.stopImmediatePropagation();
                e.preventDefault();
            }
        }, true);
    }

    // "Quick changes": the everyday settings (price formula, quantity, rounding) inside the panel,
    // so they can be changed without opening Settings. Everything here reads and writes the same
    // profile Settings does, for the page you are on. The preset list is filled in the first time
    // the section is opened, because it is built from tables defined further down the script.
    function buildQuickChanges(){
        const box = document.createElement('div');
        box.className = 'tmf-quick';
        box.innerHTML =
            '<div class="tmf-quick-toggle">' + svgIcon('quick') + '<span class="tmf-quick-label">Quick changes</span><span class="tmf-quick-arrow">' + svgIcon('chevron') + '</span></div>' +
            '<div class="tmf-quick-panel">' +
                '<label>Preset</label><div class="tmf-quick-row"><select class="tmf-quick-preset"></select><button type="button" class="tmf-quick-btn tmf-quick-del" title="Delete the selected custom preset" disabled>' + svgIcon('x') + '</button></div>' +
                '<label>Price formula</label><input type="text" class="tmf-quick-formula" spellcheck="false" autocomplete="off">' +
                '<div class="tmf-quick-note"></div>' +
                '<label>Quantity</label>' +
                '<select class="tmf-quick-qty">' +
                    '<option value="max">All</option><option value="max-1">Keep 1</option><option value="1">Just 1</option><option value="skip">Never list</option>' +
                '</select>' +
                '<label>Round price</label>' +
                '<select class="tmf-quick-round"><option value="0">Exact</option><option value="10">To $10</option><option value="100">To $100</option><option value="1000">To $1,000</option></select>' +
                '<label>Round direction</label>' +
                '<select class="tmf-quick-dir"><option value="nearest">Nearest</option><option value="down">Always down</option><option value="up">Always up</option></select>' +
                '<label class="tmf-quick-check"><input type="checkbox" class="tmf-quick-npc"> Warn when an NPC pays more</label>' +
                '<label>Save as a preset</label>' +
                '<div class="tmf-quick-row"><input type="text" class="tmf-quick-name" placeholder="Preset name" maxlength="24" spellcheck="false" autocomplete="off"><button type="button" class="tmf-quick-btn tmf-quick-save">Save</button></div>' +
            '</div>';
        const formula = box.querySelector('.tmf-quick-formula');
        const note = box.querySelector('.tmf-quick-note');
        box.querySelector('.tmf-quick-toggle').addEventListener('click', function(event){
            event.stopPropagation();
            box.classList.toggle('tmf-quick--open');
            if (box.classList.contains('tmf-quick--open')) {
                refreshQuickChanges();
                box.scrollIntoView({ block: 'nearest' }); // the fields can open below the fold
            }
        });
        // A click inside the panel must not count as a click on the bar's header.
        box.querySelector('.tmf-quick-panel').addEventListener('click', function(event){ event.stopPropagation(); });
        formula.addEventListener('input', function(){
            const problem = settingProblem(formula.value);
            formula.classList.toggle('tmf-quick-bad', problem != null);
            note.className = 'tmf-quick-note ' + (problem != null ? 'tmf-bad' : 'tmf-ok');
            note.textContent = problem != null ? problem : describeSetting(formula.value);
        });
        const presetSelect = box.querySelector('.tmf-quick-preset');
        const deleteButton = box.querySelector('.tmf-quick-del');
        // Editing any control by hand means the shown preset no longer describes the settings.
        function manualChange(){
            presetSelect.value = '';
            deleteButton.disabled = true;
            applyQuickChanges(false);
        }
        // Remember which controls the person really used, so a change event that did not come from
        // them (a phone re-sending one, Settings refreshing the panel) can never save anything.
        [['.tmf-quick-formula', 'delta'], ['.tmf-quick-qty', 'qty'], ['.tmf-quick-round', 'round'], ['.tmf-quick-dir', 'roundDir']].forEach(function(pair){
            ['focus', 'pointerdown', 'touchstart', 'keydown', 'input'].forEach(function(type){
                box.querySelector(pair[0]).addEventListener(type, function(){ quickDirty.add(pair[1]); }, { passive: true });
            });
        });
        formula.addEventListener('change', manualChange);
        formula.addEventListener('keydown', function(event){
            event.stopPropagation();
            if (event.key === 'Enter') {
                formula.blur();
            }
        });
        presetSelect.addEventListener('change', function(event){
            const value = event.target.value;
            deleteButton.disabled = value.indexOf('my:') !== 0;
            if (value === '') {
                return;
            }
            if (value.indexOf('my:') === 0) {
                const preset = readCustomPresets()[parseInt(value.substring(3), 10)];
                if (preset != null) {
                    formula.value = preset.formula;
                    setQuickQuantity(preset.qty);
                    box.querySelector('.tmf-quick-round').value = String(preset.round);
                    box.querySelector('.tmf-quick-dir').value = preset.dir;
                    formula.dispatchEvent(new Event('input'));
                    applyQuickChanges(true);
                }
                return;
            }
            // A built-in preset only sets the formula, as it always has.
            formula.value = value;
            formula.dispatchEvent(new Event('input'));
            quickDirty.add('delta');
            applyQuickChanges();
            event.target.value = '';
        });
        ['.tmf-quick-qty', '.tmf-quick-round', '.tmf-quick-dir'].forEach(function(selector){
            box.querySelector(selector).addEventListener('change', manualChange);
        });
        box.querySelector('.tmf-quick-name').addEventListener('keydown', function(event){
            event.stopPropagation();
            if (event.key === 'Enter') {
                saveQuickPreset();
            }
        });
        box.querySelector('.tmf-quick-save').addEventListener('click', saveQuickPreset);
        box.querySelector('.tmf-quick-npc').addEventListener('change', function(event){
            npcWarnOn = event.target.checked;
            try {
                localStorage.setItem(NPC_WARN_KEY, npcWarnOn ? '1' : '0');
            } catch (error) {
                // Blocked storage: the choice still holds until the page reloads.
            }
            if (!npcWarnOn){
                clearNpcMarks(document);
            } else if (!hasUsableApiKey()){
                quickNote('NPC warnings need a Torn API key. Add one in Settings.', false);
            } else {
                quickNote('NPC warnings on. They show the next time you fill a row.', true);
            }
        });
        deleteButton.addEventListener('click', function(){
            const index = parseInt(presetSelect.value.substring(3), 10);
            const list = readCustomPresets();
            if (presetSelect.value.indexOf('my:') !== 0 || list[index] == null) {
                return;
            }
            const removed = list.splice(index, 1)[0];
            writeCustomPresets(list);
            refreshQuickChanges();
            quickNote('Deleted preset "' + removed.name + '".', true);
        });
        return box;
    }

    // Custom presets: a name plus the four quick settings, kept per page like everything else.
    const CUSTOM_PRESETS_KEY = isBazaarPage ? "freaky-market-helper-bazaar-custom-presets" : "freaky-market-helper-custom-presets";
    function readCustomPresets(){
        try {
            const parsed = JSON.parse(localStorage.getItem(CUSTOM_PRESETS_KEY) ?? '[]');
            return Array.isArray(parsed) ? parsed.filter(function(item){
                return item != null && typeof item.name === 'string' && typeof item.formula === 'string';
            }).map(function(item){
                return {
                    name: item.name,
                    formula: item.formula,
                    qty: typeof item.qty === 'string' && item.qty !== '' ? item.qty : 'max',
                    round: ROUNDING_STEPS.indexOf(Number(item.round)) !== -1 ? Number(item.round) : 0,
                    dir: ROUNDING_DIRS.indexOf(item.dir) !== -1 ? item.dir : 'nearest'
                };
            }) : [];
        } catch (error) {
            return [];
        }
    }

    function writeCustomPresets(list){
        try {
            localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(list));
        } catch (error) {
            console.warn('[FreakyMarketHelper] Could not store presets:', error);
        }
    }

    function quickNote(message, ok){
        const note = document.querySelector('.tmf-quick-note');
        if (note != null) {
            note.className = 'tmf-quick-note ' + (ok ? 'tmf-ok' : 'tmf-bad');
            note.textContent = message;
        }
    }

    // Quantity can be a value the dropdown does not list (a number, max-3): show it as "Custom".
    function setQuickQuantity(value){
        const qty = document.querySelector('.tmf-quick-qty');
        if (qty == null) {
            return;
        }
        Array.from(qty.querySelectorAll('.tmf-quick-custom')).forEach(function(option){ option.remove(); });
        if (!Array.from(qty.options).some(function(option){ return option.value === value; })) {
            const custom = document.createElement('option');
            custom.className = 'tmf-quick-custom';
            custom.value = value;
            custom.textContent = 'Custom: ' + value;
            qty.appendChild(custom);
        }
        qty.value = value;
    }

    function saveQuickPreset(){
        const box = document.querySelector('.tmf-quick');
        if (box == null) {
            return;
        }
        const nameInput = box.querySelector('.tmf-quick-name');
        const name = nameInput.value.trim();
        const formula = box.querySelector('.tmf-quick-formula').value.trim();
        if (name === '') {
            quickNote('Type a name for the preset first.', false);
            nameInput.focus();
            return;
        }
        const problem = settingProblem(formula);
        if (problem != null || formula === '') {
            quickNote(problem != null ? problem : 'Enter a price formula to save.', false);
            return;
        }
        const preset = {
            name: name,
            formula: formula,
            qty: box.querySelector('.tmf-quick-qty').value,
            round: Number(box.querySelector('.tmf-quick-round').value),
            dir: box.querySelector('.tmf-quick-dir').value
        };
        const list = readCustomPresets();
        const existing = list.findIndex(function(item){ return item.name.toLowerCase() === name.toLowerCase(); });
        if (existing !== -1) {
            list[existing] = preset;
        } else {
            list.push(preset);
        }
        writeCustomPresets(list);
        nameInput.value = '';
        refreshQuickChanges();
        const select = box.querySelector('.tmf-quick-preset');
        select.value = 'my:' + (existing !== -1 ? existing : list.length - 1);
        box.querySelector('.tmf-quick-del').disabled = false;
        quickNote((existing !== -1 ? 'Updated' : 'Saved') + ' preset "' + name + '".', true);
    }

    // Show the saved settings of this page in the quick panel.
    function refreshQuickChanges(){
        const box = document.querySelector('.tmf-quick');
        if (box == null) {
            return;
        }
        try {
            const profile = loadProfile(PAGE_PROFILE);
            const presets = isBazaarPage ? BAZAAR_PRESETS : PRICE_PRESETS;
            const mine = readCustomPresets();
            box.querySelector('.tmf-quick-preset').innerHTML = '<option value="">Choose a preset…</option>' +
                (mine.length > 0 ? '<optgroup label="My presets">' + mine.map(function(preset, index){
                    return '<option value="my:' + index + '">' + escapeHtml(preset.name) + '</option>';
                }).join('') + '</optgroup>' : '') +
                '<optgroup label="Built-in">' + presets.map(function(preset){
                    return '<option value="' + escapeHtml(preset.formula) + '">' + escapeHtml(preset.label) + '</option>';
                }).join('') + '</optgroup>';
            box.querySelector('.tmf-quick-del').disabled = true;
            const formula = box.querySelector('.tmf-quick-formula');
            formula.value = profile.delta;
            formula.dispatchEvent(new Event('input'));
            setQuickQuantity(profile.qty);
            box.querySelector('.tmf-quick-round').value = String(profile.round ?? 0);
            box.querySelector('.tmf-quick-dir').value = roundingDir;
            box.querySelector('.tmf-quick-npc').checked = npcWarnOn;
            quickShown = readQuickControls(box);
            quickDirty.clear();
        } catch (error) {
            console.warn('[FreakyMarketHelper] Quick changes could not load yet:', error);
        }
    }

    // Save whatever the quick panel shows. A formula that does not parse is left unsaved and
    // marked, so a typo can never reach the fill buttons.
    // What the quick panel showed the last time it matched the saved settings. A change is only
    // saved for a control that now differs from this, so a stale value left in the panel (a box you
    // were typing in, a phone re-sending a change) can never overwrite what Settings just saved.
    let quickShown = null;
    // Controls the person has actually touched since the panel last matched the saved settings. A
    // change event for a control not in here is not from them, so it is ignored.
    let quickDirty = new Set();

    function readQuickControls(box){
        return {
            delta: box.querySelector('.tmf-quick-formula').value,
            qty: box.querySelector('.tmf-quick-qty').value,
            round: Number(box.querySelector('.tmf-quick-round').value),
            roundDir: box.querySelector('.tmf-quick-dir').value
        };
    }

    // force: a preset was picked on purpose, so all four values are saved.
    function applyQuickChanges(force){
        const box = document.querySelector('.tmf-quick');
        if (box == null) {
            return;
        }
        const now = readQuickControls(box);
        if (settingProblem(now.delta) != null) {
            return;
        }
        const draft = profileToDraft(loadProfile(PAGE_PROFILE));
        let changed = false;
        ['delta', 'qty', 'round', 'roundDir'].forEach(function(field){
            if (force === true || (quickDirty.has(field) && (quickShown == null || now[field] !== quickShown[field]))) {
                draft[field] = now[field];
                changed = true;
            }
        });
        if (!changed) {
            return;
        }
        saveProfileDraft(PAGE_PROFILE, draft);
        quickShown = now;
        quickDirty.clear();
        const note = box.querySelector('.tmf-quick-note');
        note.className = 'tmf-quick-note tmf-ok';
        note.textContent = 'Saved. ' + describeSetting(draft.delta.trim() === '' ? PROFILE_DEFAULT_DELTA[PAGE_PROFILE] : draft.delta);
    }

    function ensureFillAllUI(){
        let bar = document.querySelector(".tmf-fillall-bar");
        if (bar == null) {
            bar = document.createElement('div');
            bar.className = 'tmf-fillall-bar';
            const grip = document.createElement('span');
            grip.className = 'tmf-fillall-grip';
            grip.innerHTML = svgIcon('grip');
            grip.title = 'Drag to move';
            const head = document.createElement('div');
            head.className = 'tmf-fillall-head';
            head.title = 'Freaky Market Helper: click to open or close, drag to move';
            const body = document.createElement('div');
            body.className = 'tmf-fillall-body';
            // Second way into the settings, next to the always-visible Fill All button —
            // the press-and-hold on a row's fill button remains available too.
            const cog = document.createElement('span');
            cog.className = 'tmf-fillall-cog';
            cog.innerHTML = svgIcon('settings') + '<span class="tmf-cog-label">Settings</span>';
            cog.title = 'Open Freaky Market Helper settings';
            const btn = document.createElement('input');
            btn.type = 'button';
            btn.className = 'tmf-fillall-btn'; // not torn-btn: Torn's hover turns its text white on our white
            const dot = document.createElement('span');
            dot.className = 'tmf-autofill-dot';
            const report = document.createElement('span');
            report.className = 'tmf-fillall-report';
            report.title = 'Session receipt: what you have listed and what it is worth';
            report.innerHTML = svgIcon('receipt') + '<span class="tmf-report-label">Session receipt</span><span class="tmf-report-count"></span>';
            const selectAll = document.createElement('span');
            selectAll.className = 'tmf-fillall-report tmf-select-all';
            selectAll.title = 'Fill every item showing, top to bottom, one item per press (with a category tab open: just that tab). Press Next for each one.';
            selectAll.innerHTML = svgIcon('select') + '<span class="tmf-report-label">Select all</span>';
            selectAll.style.display = 'none';
            selectAll.addEventListener('click', function(event){
                event.stopPropagation();
                pressSelectRow(false);
            });
            const clearAll = document.createElement('span');
            clearAll.className = 'tmf-fillall-report tmf-clear-all';
            clearAll.title = 'Empty every filled item showing, one item per press. Press Next for each one.';
            clearAll.innerHTML = svgIcon('ban') + '<span class="tmf-report-label">Clear all</span>';
            clearAll.style.display = 'none';
            clearAll.addEventListener('click', function(event){
                event.stopPropagation();
                pressSelectRow(true);
            });
            const checkRowsBtn = document.createElement('span');
            checkRowsBtn.className = 'tmf-fillall-report tmf-check-rows';
            checkRowsBtn.title = 'Look through the rows for an amount with no price, which is what Torn calls a missing price';
            checkRowsBtn.innerHTML = svgIcon('check') + '<span class="tmf-report-label">Check rows</span>';
            checkRowsBtn.style.display = 'none';
            checkRowsBtn.addEventListener('click', function(event){
                event.stopPropagation();
                checkRows();
            });
            const updateAll = document.createElement('span');
            updateAll.className = 'tmf-fillall-report tmf-update-all';
            updateAll.title = 'Re-price the listings on this page one per press with your Bazaar setting. Listings at $1 are left alone.';
            updateAll.innerHTML = svgIcon('refresh') + '<span class="tmf-report-label">Update all</span>';
            updateAll.style.display = 'none';
            updateAll.addEventListener('click', function(event){
                event.stopPropagation();
                if (manageUpdating){
                    pressNext();
                } else {
                    updateAllManage();
                }
            });
            const stopRow = document.createElement('span');
            stopRow.className = 'tmf-fillall-report tmf-step-stop';
            stopRow.title = 'Stop the current run';
            stopRow.innerHTML = svgIcon('x') + '<span class="tmf-report-label">Stop</span>';
            stopRow.addEventListener('click', function(event){
                event.stopPropagation();
                stopEverything();
            });
            if (isBazaarPage){
                const dollar = document.createElement('span');
                dollar.className = 'tmf-fillall-dollar';
                dollar.innerHTML = svgIcon('dollar') + '<span class="tmf-dollar-label">Dollar bazaar</span>';
                dollar.title = 'Dollar bazaar: list everything for $1';
                dollar.classList.toggle('tmf-fillall-dollar--on', dollarBazaar);
                dollar.addEventListener('click', function(event){
                    event.stopPropagation();
                    dollarBazaar = !dollarBazaar;
                    try {
                        localStorage.setItem(DOLLAR_BAZAAR_KEY, dollarBazaar ? '1' : '0');
                    } catch (error) {
                        // Blocked storage: the mode still holds until the page reloads.
                    }
                    dollar.classList.toggle('tmf-fillall-dollar--on', dollarBazaar);
                    showToast(dollarBazaar ? 'Dollar bazaar ON: fills list at $1.' : 'Dollar bazaar off: normal pricing.');
                });
                const listToggle = buildShopToggle('list', 'List view', 'Show this bazaar as one list, top to bottom',
                    function(){ return shopListOn; },
                    function(on){ shopListOn = on; localStorage.setItem(SHOP_LIST_KEY, on ? '1' : '0'); });
                const picToggle = buildShopToggle('image', 'Item pictures', 'Show or hide the item pictures in the list',
                    function(){ return shopImagesOn; },
                    function(on){ shopImagesOn = on; localStorage.setItem(SHOP_IMAGES_KEY, on ? '1' : '0'); });
                picToggle.classList.add('tmf-shop-pictures');
                body.append(btn, listToggle, picToggle, selectAll, clearAll, checkRowsBtn, updateAll, report, cog, stopRow, dollar);
            } else {
                body.append(btn, selectAll, clearAll, checkRowsBtn, report, cog, stopRow);
            }
            body.append(buildQuickChanges());
            const title = document.createElement('span');
            title.className = 'tmf-fillall-title';
            title.textContent = 'Freaky Market Helper';
            const chev = document.createElement('span');
            chev.className = 'tmf-fillall-chev';
            chev.innerHTML = svgIcon('chevron');
            const bubble = document.createElement('span');
            bubble.className = 'tmf-fillall-bubble';
            bubble.title = 'Freaky Market Helper';
            bubble.innerHTML = '<svg width="54" height="54" viewBox="0 0 54 54" aria-hidden="true">' +
                '<circle class="tmf-coin-edge" cx="27" cy="27" r="22.5" pathLength="24"/>' +
                '<circle class="tmf-coin-rim" cx="27" cy="27" r="17.5"/><text x="27" y="34">F</text></svg>';
            head.append(grip, title, dot, chev, bubble);
            bar.append(head, body);
            report.addEventListener('click', function(event){
                event.stopPropagation();
                openReportModal();
            });
            cog.addEventListener('click', function(event){
                event.stopPropagation();
                openSettingsModal();
            });
            btn.addEventListener('click', function(event){
                event.stopPropagation();
                if (autoFillActive) {
                    pressNext();
                } else {
                    startAutoFill();
                }
            });
            document.body.appendChild(bar);
            attachFillAllDrag(bar);
            // Quick changes and page switches change the height: keep a moved panel on screen.
            new ResizeObserver(function(){ applyFillAllState(bar); }).observe(body);
            applyFillAllState(bar);
        }
        if (document.querySelector(".tmf-viewport-border") == null) {
            const border = document.createElement('div');
            border.className = 'tmf-viewport-border';
            document.body.appendChild(border);
        }
        applyChatRelativeZIndex();
        updateAutoFillUI();
        updateReportBadge();
    }

    // Torn's chat is a body-level overlay anchored bottom-right. Read its z-index and
    // drop our floating UI just below it so an open chat window is never overshadowed.
    function detectChatZIndex(){
        let el = document.querySelector("#chatRoot");
        while (el && el !== document.body) {
            let z = parseInt(window.getComputedStyle(el).zIndex, 10);
            if (!isNaN(z)) {
                return z;
            }
            el = el.parentElement;
        }
        return null;
    }

    function applyChatRelativeZIndex(){
        let bar = document.querySelector(".tmf-fillall-bar");
        if (bar == null) {
            return;
        }
        if (chatRelativeZBase == null) {
            let chatZ = detectChatZIndex();
            if (chatZ == null) {
                // Chat may not have mounted yet; retry shortly without blocking, but give up
                // eventually — a page that never mounts the chat must not be polled forever.
                if (chatZRetries++ < CHAT_Z_MAX_RETRIES) {
                    setTimeout(applyChatRelativeZIndex, 1500);
                }
                return;
            }
            chatRelativeZBase = Math.max(chatZ - 1, 1);
        }
        bar.style.zIndex = chatRelativeZBase;
        let border = document.querySelector(".tmf-viewport-border");
        if (border != null) {
            border.style.zIndex = Math.max(chatRelativeZBase - 1, 1);
        }
        let toast = document.querySelector(".tmf-toast");
        if (toast != null) {
            toast.style.zIndex = chatRelativeZBase;
        }
    }

    function updateAutoFillUI(){
        let bar = document.querySelector(".tmf-fillall-bar");
        if (bar != null) {
            let idle = (isBazaarPage && getCurrentPage() === pages.ViewItems) ? "Update favourites" : "Fill favourites";
            bar.querySelector(".tmf-fillall-btn").value = autoFillActive ? (autoFillLabel || "Working...") : idle;
            bar.classList.toggle("tmf-fillall-bar--active", autoFillActive);
        }
        let border = document.querySelector(".tmf-viewport-border");
        if (border != null) {
            border.classList.toggle("tmf-viewport-border--active", autoFillActive);
        }
    }

    function showToast(message){
        let toast = document.querySelector('.tmf-toast');
        if (toast == null){
            toast = document.createElement('div');
            toast.className = 'tmf-toast';
            document.body.appendChild(toast);
            if (chatRelativeZBase != null) {
                toast.style.zIndex = chatRelativeZBase;
            }
        }
        toast.textContent = message;
        // Above or below the panel, whichever has more room, so it never hides the buttons.
        let panel = document.querySelector('.tmf-fillall-bar')?.getBoundingClientRect();
        let below = panel != null && window.innerHeight - panel.bottom > panel.top;
        toast.style.top = below ? 'auto' : '8px';
        toast.style.bottom = below ? '8px' : 'auto';
        toast.classList.add('tmf-toast--visible');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function(){
            toast.classList.remove('tmf-toast--visible');
        }, Math.max(4000, message.length * 60)); // long summaries need time to read
    }

    function startAutoFill(){
        if (selectAllRunning || manageUpdating){
            showToast('Another run is going. Press Next to carry on, or Stop.');
            return;
        }
        if (favourites.size === 0){
            showToast('No favourites set yet — tap the star next to an item first, then use Fill favourites.');
            return;
        }
        checkApiKey();
        if (needsTornApiKey() && !hasUsableApiKey()){
            showToast('A public Torn API key is needed for this price source. Add one in Settings.');
            return;
        }
        autoFillActive = true;
        autoFillQueue = [];
        autoFillDone = new WeakMap();
        autoFillRetries = new Map();
        autoFillLabel = 'Working...';
        syncStopRow();
        updateAutoFillUI();
        enqueueVisibleFavourites();
        runAutoFillLoop();
    }

    function stopAutoFill(){
        autoFillActive = false;
        autoFillLabel = '';
        releaseStep();
        syncStopRow();
        autoFillQueue = [];
        updateAutoFillUI();
    }

    function enqueueVisibleFavourites(){
        document.querySelectorAll(".fmh-processed[data-tmf-item-id]").forEach(enqueueFavouriteRow);
    }

    // Whether a row is actually showing: a row in a category tab that is not open can still be in
    // the page, but hidden, and Fill All must leave it alone.
    function isRowShown(el){
        if (el == null || !el.isConnected){
            return false;
        }
        if (typeof el.checkVisibility === 'function'){
            if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: false })){
                return false;
            }
        }
        if (el.getClientRects().length === 0){
            return false;
        }
        let rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0){
            return false;
        }
        return el.closest('[hidden], [aria-hidden="true"]') == null;
    }

    // Torn greys out an item you are wearing or wielding: it locks the tick box and shows "Equipped"
    // where the boxes would be. Any one of those signs is enough.
    function isEquippedRow(row){
        if (currentPage !== pages.AddItems){
            return false;
        }
        return row.closest('li.disabled, .tmf-bz-row.disabled') != null
            || row.querySelector('input[type=checkbox]:disabled') != null
            || Array.from(row.querySelectorAll('*')).some(function(el){
                return el.childElementCount === 0 && el.textContent.trim().toLowerCase() === 'equipped' && isRowShown(el);
            });
    }

    function equippedNote(rows){
        let count = rows.filter(isEquippedRow).length;
        return count > 0 ? count + ' equipped skipped' : '';
    }

    function enqueueFavouriteRow(wrapper){
        if (!autoFillActive) {
            return;
        }
        if (!isRowShown(wrapper) || isEquippedRow(wrapper)) {
            return;
        }
        let itemId = parseInt(wrapper.dataset.tmfItemId, 10);
        if (!favourites.has(itemId) || excluded.has(itemId) || autoFillDone.get(wrapper) === itemId || autoFillQueue.includes(wrapper)) {
            return;
        }
        autoFillQueue.push(wrapper);
    }

    async function runAutoFillLoop(){
        if (autoFillLoopRunning) {
            return;
        }
        autoFillLoopRunning = true;
        try {
            while (autoFillActive && autoFillQueue.length > 0) {
                let wrapper = autoFillQueue.shift();
                let itemId = parseInt(wrapper.dataset.tmfItemId, 10);
                if (!isRowShown(wrapper) || isEquippedRow(wrapper) || !favourites.has(itemId) || excluded.has(itemId)) {
                    // Row unmounted, hidden (another category tab was opened) or unfavourited
                    // meanwhile; the observer re-queues it if it shows up again.
                    continue;
                }
                autoFillDone.set(wrapper, itemId);
                let fillBtn = wrapper.querySelector(".fmh-button");
                if (fillBtn == null || fillBtn.getAttribute('data-action-flag') !== 'fill') {
                    // Already filled (button is in "clear" state) — count as done.
                    continue;
                }
                let status;
                markRow(wrapper, 'busy');
                followRow(wrapper);
                try {
                    status = await performFill(fillBtn, itemId, false);
                } catch (error) {
                    // A single row with unexpected DOM must not abort the whole run.
                    console.error("[FreakyMarketHelper] Fill All failed for item " + itemId + ":", error);
                    status = "error";
                }
                if (status === "rate-limited") {
                    markRow(wrapper, 'wait');
                    autoFillQueue.unshift(wrapper); // the same row again on the next press
                    showToast('API limit reached. Wait a few seconds, then press Next to try this item again.');
                    let go = await awaitStep(setAutoFillLabel, 'Next (retry)');
                    if (!go) {
                        break;
                    }
                    continue;
                }
                if (status === "invalid-key") {
                    console.error("[FreakyMarketHelper] Stopping Fill All: API key is invalid.");
                    stopAutoFill();
                    break;
                }
                markRow(wrapper, status === "ok" ? 'done' : (status === "skipped" ? 'skip' : 'fail'));
                if (status !== "ok" && status !== "skipped") {
                    console.warn("[FreakyMarketHelper] Fill All skipped item " + itemId + " after error.");
                }
                if (autoFillActive && autoFillQueue.length > 0) {
                    let go = await awaitStep(setAutoFillLabel, 'Next (' + autoFillQueue.length + ' left)');
                    if (!go) {
                        break;
                    }
                }
            }
        } finally {
            autoFillLoopRunning = false;
        }
        if (autoFillActive && autoFillQueue.length === 0) {
            stopAutoFill();
            let note = equippedNote(selectAllRows().filter(function(row){ return favourites.has(parseInt(row.dataset.tmfItemId, 10)); }));
            showToast('Done' + (note !== '' ? ', ' + note : '') + '. Press Fill favourites again for any rows that show later.');
        }
    }

    let autoFillLabel = '';
    function setAutoFillLabel(text){
        autoFillLabel = text;
        updateAutoFillUI();
    }

    // ---- Human-paced steps --------------------------------------------------------------------
    // Torn wants every action to come from a real press. The bulk buttons therefore work one item
    // per press: the first press does the first item, then the same button turns into "Next" and
    // each further press does exactly one more. The script never clicks anything on the page.
    let stepWaiter = null;
    let stepRuns = 0;

    function awaitStep(setLabel, text){
        setLabel(text);
        syncStopRow();
        return new Promise(function(resolve){ stepWaiter = resolve; });
    }

    function pressNext(){
        if (stepWaiter == null){
            return false;
        }
        let resolve = stepWaiter;
        stepWaiter = null;
        resolve(true);
        return true;
    }

    function releaseStep(){
        if (stepWaiter != null){
            let resolve = stepWaiter;
            stepWaiter = null;
            resolve(false);
        }
    }

    function stopEverything(){
        stopAutoFill();
        selectAllStop = true;
        manageStopRequested = true;
        releaseStep();
        showToast('Stopped. Press the button again to start over.');
    }

    function anyRunActive(){
        return autoFillActive || selectAllRunning || manageUpdating;
    }

    // Stop shows only during a run, in the place of Settings, so the buttons never move while you tap Next.
    function syncStopRow(){
        document.querySelectorAll('.tmf-fillall-bar').forEach(function(el){
            el.classList.toggle('tmf-fillall-bar--run', anyRunActive());
        });
    }

    let tickHintShown = false;
    function hintTickBox(){
        if (!tickHintShown){
            tickHintShown = true;
            showToast('This item has a tick box: tick it yourself, the script does not click for you.');
        }
    }

    function sleep(ms){
        return new Promise(function(resolve){ setTimeout(resolve, ms); });
    }

    function randomBetween(min, max){
        return min + Math.random() * (max - min);
    }

    function loadCategoryDeltas(){
        try {
            let parsed = JSON.parse(localStorage.getItem(categoryDeltasKey) ?? "{}");
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        } catch (error) {
            console.error("[FreakyMarketHelper] Failed to load category deltas:", error);
            return {};
        }
    }

    function loadCategoryQuantities(){
        try {
            let parsed = JSON.parse(localStorage.getItem(categoryQuantitiesKey) ?? "{}");
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        } catch (error) {
            console.error("[FreakyMarketHelper] Failed to load category quantities:", error);
            return {};
        }
    }

    function loadItemCategoryCache(){
        try {
            let parsed = JSON.parse(localStorage.getItem(itemCategoryCacheKey) ?? "{}");
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        } catch (error) {
            return {};
        }
    }

    // Returns the cached {type, ts} for an item, normalising legacy bare-string entries
    // (which predate timestamps) to an immediately-stale ts so they get re-verified.
    function getCachedCategory(itemId){
        let entry = itemCategoryCache[itemId];
        if (entry == null){
            return null;
        }
        if (typeof entry === 'string'){
            return { type: entry, ts: 0 };
        }
        if (typeof entry === 'object' && typeof entry.type === 'string'){
            return { type: entry.type, ts: typeof entry.ts === 'number' ? entry.ts : 0 };
        }
        return null;
    }

    function cacheItemCategory(itemId, type){
        itemCategoryCache[itemId] = { type: type, ts: Date.now() };
        try {
            localStorage.setItem(itemCategoryCacheKey, JSON.stringify(itemCategoryCache));
        } catch (error) {
            // Ignore storage quota errors; the in-memory cache still helps this session.
        }
    }

    function clearItemCategoryCache(){
        itemCategoryCache = {};
        try {
            localStorage.removeItem(itemCategoryCacheKey);
        } catch (error) {
            // Ignore storage errors; the in-memory cache is cleared regardless.
        }
    }

    // ---- Bazaar page ---------------------------------------------------------------------------
    // Click (focus) a price box and it fills in the price; click an amount box and it fills in how
    // many you own. Works on both Add Items and Manage Items. Prices come from the same formula
    // engine as the Item Market, with their own setting (bazaarDeltaRaw).

    // Set an input's value in a way React notices: the native setter, a reset of React's value
    // tracker, then a bubbling input event.
    function setReactValue(input, value){
        let setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
        if (setter != null && setter.set != null){
            setter.set.call(input, value);
        } else {
            input.value = value;
        }
        if (input._valueTracker != null){
            input._valueTracker.setValue('');
        }
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('keyup', { bubbles: true }));
    }

    // The nearest ancestor that holds an item image, which is the row the input belongs to.
    function findItemRow(input){
        let el = input.parentElement;
        for (let depth = 0; el != null && depth < 10; depth++, el = el.parentElement){
            let img = el.querySelector('img[src*="items/"]');
            if (img != null){
                let match = img.src.match(/items\/(\d+)\//);
                if (match != null){
                    // The image and the price box can sit in different cells; widen the row until
                    // it also holds the amount box, without ever swallowing a neighbouring row.
                    let row = el;
                    for (let up = 0; up < 4 && row.querySelector('.amount .clear-all:not([type=hidden])') == null && row.parentElement != null
                         && row.parentElement.querySelectorAll('.input-money:not([type=hidden])').length === 1; up++){
                        row = row.parentElement;
                    }
                    return { row: row, itemId: parseInt(match[1], 10) };
                }
            }
        }
        return null;
    }

    function bazaarNeedsKey(){
        return formulaBranches(bazaarDeltaRaw).some(function(branch){
            return sourceOf(branch) !== SOURCE_BAZAAR;
        });
    }

    // The price a bazaar click would set, or null (after saying why) when there isn't one.
    async function bazaarPriceFor(itemId){
        if (dollarBazaar){
            return 1;
        }
        if (bazaarNeedsKey() && !hasUsableApiKey()){
            showToast('A public Torn API key is needed for this price source. Add one in the settings.');
            return null;
        }
        try {
            let pricing = await priceSetting(bazaarDeltaRaw, itemId, null, null);
            if (getPricesStatus(pricing.prices) !== 'ok'){
                showToast(pricing.prices != null && pricing.prices.price != null ? String(pricing.prices.price) : 'Could not price this item.');
                return null;
            }
            return GetPrice(pricing.prices, pricing.formula);
        } catch (error) {
            console.error("[FreakyMarketHelper] Bazaar price failed for item " + itemId + ":", error);
            showToast('Failed!');
            return null;
        }
    }

    // True once a Fill (button, select box or Fill All) has set this row, so a later click on the
    // box does not overwrite it.
    function rowIsFilled(row){
        let button = row.querySelector('.fmh-button');
        return button != null && button.getAttribute('data-action-flag') === 'clear';
    }

    // Add Items only: on Manage this would overwrite $1 listings, or fill $1 in Dollar bazaar mode.
    // The item is read at tap time, because Torn can reuse the box for another item.
    async function onBazaarPriceFocus(input){
        let found = findItemRow(input);
        if (getCurrentPage() !== pages.AddItems || found == null){
            return;
        }
        let itemId = String(found.itemId);
        let state = input.dataset.tmfBazaarItem === itemId ? input.dataset.tmfBazaar : '1';
        if (state === 'busy' || state === 'done' || (state === 'typed' && input.value !== '') || rowIsFilled(found.row)){
            return;
        }
        input.dataset.tmfBazaar = 'busy';
        input.dataset.tmfBazaarItem = itemId;
        let before = input.value;
        let price = await bazaarPriceFor(found.itemId);
        if (input.dataset.tmfBazaarItem !== itemId){
            return; // the box now belongs to another item, which has been tapped since
        }
        input.dataset.tmfBazaar = '1'; // unless a price is set below, the next click tries again
        let button = found.row.querySelector('.fmh-button');
        if (price == null || findItemRow(input)?.itemId !== found.itemId || button?.dataset.tmfBusy != null){
            return;
        }
        if (input.value !== before){
            input.dataset.tmfBazaar = 'typed'; // your own price wins
            return;
        }
        setReactValue(input, price);
        input.dataset.tmfBazaar = 'done';
        checkNpcPrice(found.row, found.itemId, price, true);
    }

    // How many of the item the row shows ("x5"); a row with no count is a single item.
    function readBazaarInventory(row){
        let label = row.querySelector('.name-wrap .t-hide') ?? row.querySelector('[class*=name] .t-hide');
        let text = label != null ? label.textContent : '';
        if (text.trim() === ''){
            return 1;
        }
        let parsed = parseInt(text.replace(/[^\d]/g, ''), 10);
        return !isNaN(parsed) && parsed > 0 ? parsed : 1;
    }

    function onBazaarAmountFocus(input, row){
        if (input.dataset.tmfBazaarAmount === 'done' || rowIsFilled(row)){
            return;
        }
        let amount = resolveQuantity(readBazaarInventory(row), getEffectiveQuantity(null));
        if (amount === null){
            return; // the quantity setting says to keep these
        }
        setReactValue(input, amount);
        input.dataset.tmfBazaarAmount = 'done';
    }

    // Add Items and Manage rows on the bazaar get the same Fill button, select box and star as the Item Market.
    function scanBazaarRows(root){
        if (currentPage == pages.ViewItems){
            scanManageRows(root);
            return;
        }
        root.querySelectorAll('.input-money:not([type=hidden])').forEach(function(input){
            if (input.closest('[class*=removeAmountInput]') != null){
                return;
            }
            let group = input.closest('.input-money-group');
            let found = findItemRow(input);
            if (group == null || found == null){
                return;
            }
            found.row.classList.add('tmf-bz-row');
            AddFillButton(group.parentElement ?? group);
        });
    }

    // The bazaar's amount box is plain text and Torn does not clamp it for us, so the exact count
    // comes from the row's own "xN" label.
    function applyBazaarQuantity(row, inputs, action, mode, isAuto){
        if (inputs.length === 0){
            return 'ok';
        }
        let hasUserAmount = inputs[0].value.length !== 0 && parseInt(inputs[0].value) >= 1;
        if (action == 'clear'){
            setQuantityInputs(inputs, '');
            return 'ok';
        }
        if (hasUserAmount){
            return 'ok'; // an amount you typed yourself wins over any quantity mode
        }
        let inventory = readBazaarInventory(row);
        let resolved = resolveQuantity(inventory, mode);
        if (resolved === null){
            setQuantityInputs(inputs, '');
            reportSkipped(mode, inventory, isAuto);
            return 'skipped';
        }
        setQuantityInputs(inputs, resolved);
        return 'ok';
    }

    function scanBazaarInputs(root){
        root.querySelectorAll('.input-money:not([type=hidden])').forEach(function(input){
            if (input.dataset.tmfBazaar != null || input.closest('[class*=removeAmountInput]') != null){
                return;
            }
            let found = findItemRow(input);
            if (found == null){
                return;
            }
            input.dataset.tmfBazaar = '1';
            input.addEventListener('focus', function(){ onBazaarPriceFocus(input); });
            // Torn's own tick box on the row: ticking it prices the row too, and unticking takes
            // back a price we set. The short delay lets Torn finish its own handling first.
            let tickBox = found.row.querySelector('input[type=checkbox]');
            if (tickBox != null && tickBox.dataset.tmfBazaarTick == null){
                tickBox.dataset.tmfBazaarTick = '1';
                tickBox.addEventListener('change', function(){
                    setTimeout(function(){
                        if (tickBox.checked){
                            onBazaarPriceFocus(input);
                        } else if (input.dataset.tmfBazaar === 'done'){
                            setReactValue(input, '');
                            input.dataset.tmfBazaar = '1';
                        }
                    }, 60);
                });
            }
            let amountInput = found.row.querySelector('.amount .clear-all:not([type=hidden])');
            if (amountInput != null && amountInput.dataset.tmfBazaarAmountBound == null){
                amountInput.dataset.tmfBazaarAmountBound = '1';
                amountInput.addEventListener('focus', function(){ onBazaarAmountFocus(amountInput, found.row); });
            }
        });
    }

    function initBazaarAutoPrice(){
        // Falls back to the body so the scan still runs if the root is renamed or not mounted yet.
        let root = document.querySelector('#bazaarRoot') ?? document.body;
        let scheduled = false;
        let scan = function(){
            scheduled = false;
            scanBazaarInputs(root);
        };
        new MutationObserver(function(){
            if (!scheduled){
                scheduled = true;
                requestAnimationFrame(scan);
            }
        }).observe(root, { childList: true, subtree: true });
        scan();
    }

    // ---- Browsing a bazaar as a list ---------------------------------------------------------
    // Torn draws a bazaar as groups (rows) of up to three items, and only the groups on screen
    // exist. Stacking each group's items inside the group's own height gives one column without
    // upsetting that. Nothing is replaced and nothing is clicked: every button is still Torn's own,
    // moved so Buy, Yes and Done land in the same spot. Parts are marked with data attributes,
    // because Torn rewrites class names.
    const SHOP_MIN_ROW_PX = 22;
    const SHOP_MAX_ROW_PX = 40;

    function isBrowsingBazaar(){
        return isBazaarPage && getCurrentPage() === pages.Other;
    }

    function buildShopToggle(icon, label, title, isOn, setOn){
        const toggle = document.createElement('span');
        toggle.className = 'tmf-fillall-report tmf-shop-toggle';
        toggle.title = title;
        toggle.setAttribute('role', 'switch');
        toggle.tabIndex = 0;
        toggle.innerHTML = svgIcon(icon) + '<span class="tmf-report-label">' + label + '</span><span class="tmf-shop-state"></span>';
        const show = function(){
            toggle.setAttribute('aria-checked', String(isOn()));
            toggle.querySelector('.tmf-shop-state').textContent = isOn() ? 'On' : 'Off';
        };
        const flip = function(event){
            event.preventDefault();
            event.stopPropagation();
            try {
                setOn(!isOn());
            } catch (error) {
                // Blocked storage: the choice still holds until the page reloads.
            }
            show();
            syncPanelForPage();
            layoutShop();
        };
        toggle.addEventListener('click', flip);
        toggle.addEventListener('keydown', function(event){
            if (event.key === 'Enter' || event.key === ' '){
                flip(event);
            }
        });
        show();
        return toggle;
    }

    // Writes only on a change, so a re-scan never restarts the Yes button's short delay.
    function setMark(el, name, value){
        if (value == null){
            if (el.hasAttribute(name)){
                el.removeAttribute(name);
            }
        } else if (el.getAttribute(name) !== value){
            el.setAttribute(name, value);
        }
    }

    const SHOP_MARKS = ['data-fmh', 'data-fmh-part', 'data-fmh-label', 'data-fmh-spot'];

    function clearShopItem(item){
        setMark(item, 'data-fmh-item', null);
        setMark(item, 'data-fmh-msg', null);
        item.querySelectorAll('[data-fmh],[data-fmh-part],[data-fmh-spot]').forEach(function(el){
            SHOP_MARKS.forEach(function(name){ setMark(el, name, null); });
        });
    }

    // Column headings, kept in view while the list scrolls. They sit just before Torn's list, never in it.
    function placeShopHead(group){
        let list = group.closest('[class*=itemsContainner]');
        if (list == null || list.previousElementSibling?.classList.contains('fmh-shop-head')){
            return;
        }
        document.querySelectorAll('.fmh-shop-head').forEach(function(old){ old.remove(); });
        let head = document.createElement('div');
        head.className = 'fmh-shop-head';
        head.innerHTML = '<span>Item</span><span>Price</span><span>Stock</span>';
        list.before(head);
    }

    function clearShopLayout(){
        document.querySelectorAll('.fmh-shop-head').forEach(function(head){ head.remove(); });
        document.querySelectorAll('[data-fmh-item]').forEach(clearShopItem);
        document.querySelectorAll('[data-fmh-group]').forEach(function(group){
            group.removeAttribute('data-fmh-group');
            group.style.removeProperty('--fmh-h');
        });
    }

    function layoutShop(){
        if (!isBazaarPage){
            return;
        }
        let groups = isBrowsingBazaar() && shopListOn
            ? Array.from(document.querySelectorAll('[class*=row___] [class*=rowItems___]')) : [];
        let columns = Math.max(0, ...groups.map(function(group){ return group.children.length; }));
        // The smallest group: one with an item's info open underneath is taller than the rest.
        let rowHeight = Math.min(...groups.map(function(group){ return group.closest('[class*=row___]').offsetHeight; }).filter(Boolean));
        let height = Math.min(Math.floor(rowHeight / columns), SHOP_MAX_ROW_PX);
        // Phones already get one column; with no room to stack, Torn's own layout is the better one.
        let single = columns === 1 && groups.length > 1;
        if (columns === 0 || single || !(height >= SHOP_MIN_ROW_PX)){
            clearShopLayout();
            return;
        }
        setMark(document.documentElement, 'data-fmh-pictures', shopImagesOn ? 'on' : 'off');
        placeShopHead(groups[0]);
        groups.forEach(function(group){
            setMark(group, 'data-fmh-group', '1');
            if (group.style.getPropertyValue('--fmh-h') !== height + 'px'){
                group.style.setProperty('--fmh-h', height + 'px');
            }
            Array.from(group.children).forEach(layoutShopItem);
        });
    }

    function shopLabel(el){
        return (el.textContent || el.value || '').replace(/\s+/g, ' ').trim();
    }

    // Which step of buying an item is at, and the Torn button that moves it on. A step this does
    // not recognise returns null and is left as Torn draws it.
    function readShopStep(item){
        let controls = Array.from(item.querySelectorAll('button,a,[role=button],input[type=submit],input[type=button]'));
        // Yes and No may not be real buttons, so any element holding just that word counts.
        let word = function(text){
            return Array.from(item.querySelectorAll('*')).filter(function(el){
                return el.children.length === 0 && shopLabel(el).toLowerCase() === text;
            }).map(function(el){ return controls.find(function(c){ return c.contains(el); }) ?? el; })[0];
        };
        let close = controls.find(function(el){
            return /close/i.test(String(el.getAttribute('class')) + ' ' + (el.getAttribute('aria-label') ?? '')) || /^[x×✕]$/i.test(shopLabel(el));
        });
        let yes = word('yes');
        if (yes != null){
            return { name: 'confirm', act: yes, label: 'Yes', no: word('no'), close: close };
        }
        let input = item.querySelector('[class*=buyAmountInput]');
        if (input != null){
            let buy = item.querySelector('button[class*=buy_]') ?? word('buy');
            return buy != null ? { name: 'buy', act: buy, label: 'Buy', input: input, close: close } : null;
        }
        if (/you bought/i.test(item.textContent)){
            return close != null ? { name: 'done', act: close, label: 'Done' } : null;
        }
        if (item.querySelector('[class*=itemDescription__]') == null || item.querySelector('[class*=price__]') == null){
            return null;
        }
        let panel = Array.from(item.querySelectorAll('[class*=controlPanelButton]'));
        let cart = panel.find(function(el){ return /buy/i.test(el.getAttribute('aria-label') ?? ''); }) ?? (panel.length > 1 ? panel[panel.length - 1] : null);
        return { name: 'idle', act: cart, label: 'Buy' };
    }

    function layoutShopItem(item){
        let step = readShopStep(item);
        if (step == null){
            // Torn's own drawing, on top and at its full height, so nothing on it is cut off. With no
            // text (the loading dots) it just keeps its place.
            clearShopItem(item);
            setMark(item, 'data-fmh-item', shopLabel(item) === '' ? 'wait' : 'other');
            return;
        }
        let marks = new Map();
        let mark = function(el, name, value){
            if (el != null){
                marks.set(el, Object.assign(marks.get(el) ?? {}, { [name]: value }));
            }
        };
        let part = function(el, name){ mark(el, 'data-fmh-part', name); };
        let msg = null;
        part(step.act, 'act');
        mark(step.act, 'data-fmh-label', step.label);
        part(step.no, 'no');
        part(step.close, 'close');
        part(step.input, 'input');

        // While a purchase is open, the normal row can still be sitting underneath it.
        if (step.name !== 'idle'){
            for (let el = step.act; el !== item; el = el.parentElement){
                Array.from(el.parentElement.children).forEach(function(other){
                    if (other !== el && (other.matches('[class*=controlPanelButton]') || other.querySelector('[class*=controlPanelButton]') != null)){
                        mark(other, 'data-fmh', 'hide');
                    }
                });
            }
        }
        let hidden = function(el){
            for (let at = el; at != null && at !== item; at = at.parentElement){
                if (marks.get(at)?.['data-fmh'] === 'hide'){
                    return true;
                }
            }
            return false;
        };
        let first = function(selector){
            return Array.from(item.querySelectorAll(selector)).find(function(el){ return !marks.has(el) && !hidden(el); });
        };
        if (step.name === 'idle' || step.name === 'buy'){
            part(first('img'), 'pic');
            part(first('p[class*=name__],[class*=name__]'), 'name');
            part(first('p[class*=price__],[class*=price__]'), 'price');
            part(first('p[class*=amount__],[class*=amount__]'), 'amount');
        }
        // Flatten the wrappers so every remaining piece lines up on the row.
        let flatten = function(el){
            let own = marks.get(el);
            if (own != null){
                return;
            }
            let holdsPart = Array.from(marks.keys()).some(function(other){ return el.contains(other); });
            let ownText = Array.from(el.childNodes).some(function(node){ return node.nodeType === 3 && node.nodeValue.trim() !== ''; });
            if (!holdsPart && (ownText || el.children.length === 0 || el.matches('button,a,input,svg,img'))){
                mark(el, 'data-fmh', 'leaf');
                return;
            }
            mark(el, 'data-fmh', 'flat');
            Array.from(el.children).forEach(flatten);
        };
        if (step.name === 'confirm' || step.name === 'done'){
            // Torn's sentence comes in pieces and line breaks: show it as one line, word for word.
            let words = [];
            let walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
            while (walker.nextNode()){
                let el = walker.currentNode.parentElement;
                let inControl = [step.act, step.no, step.close].some(function(c){ return c != null && c.contains(el); });
                if (!inControl && !hidden(el)){
                    words.push(walker.currentNode.nodeValue);
                }
            }
            msg = words.join(' ').replace(/\s+/g, ' ').trim();
            let keep = [step.act, step.no, step.close].filter(Boolean);
            let trim = function(el){
                if (marks.has(el)){
                    return;
                }
                if (keep.some(function(c){ return el.contains(c); })){
                    mark(el, 'data-fmh', 'flat');
                    Array.from(el.children).forEach(trim);
                } else {
                    mark(el, 'data-fmh', 'hide');
                }
            };
            Array.from(item.children).forEach(trim);
        } else {
            Array.from(item.children).forEach(flatten);
        }
        // Torn may only add the cart button on hover: hold its place, so hovering there brings it up.
        if (step.name === 'idle' && step.act == null && /[?&]userId=/i.test(window.location.href)){
            let pic = item.querySelector('img');
            let holder = pic != null ? pic.parentElement : null;
            while (holder != null && holder !== item && marks.get(holder)?.['data-fmh'] === 'flat' && holder.parentElement !== item
                && !holder.parentElement.matches('[class*=itemDescription__]')){
                holder = holder.parentElement;
            }
            if (holder != null && holder !== item){
                mark(holder, 'data-fmh-spot', '1');
            }
        }
        item.querySelectorAll('[data-fmh],[data-fmh-part],[data-fmh-spot]').forEach(function(el){
            if (!marks.has(el)){
                SHOP_MARKS.forEach(function(name){ setMark(el, name, null); });
            }
        });
        marks.forEach(function(wanted, el){
            SHOP_MARKS.forEach(function(name){ setMark(el, name, wanted[name] ?? null); });
        });
        setMark(item, 'data-fmh-msg', msg);
        setMark(item, 'data-fmh-item', step.name);
    }

    // ---- Bazaar Manage ---------------------------------------------------------------------
    // Manage rows are found from their item picture, never from their price box. The price box only
    // exists while a row is open, and on a phone the open part can sit outside the row's own
    // element; anchoring on the price box made one "row" swallow the whole list, so every price came
    // from the first item. Each item's boxes are now the ones between its picture and the next
    // item's picture, in page order, which holds for either layout.
    const MANAGE_IMG = 'img[src*="items/"]';

    function manageImages(root){
        return Array.from(root.querySelectorAll(MANAGE_IMG)).filter(function(img){
            return img.closest('.tmf-fillall-bar, .tmf-modal-overlay, .tmf-toast') == null && /items\/\d+\//.test(img.src);
        });
    }

    function manageRoot(){
        return document.querySelector('#bazaarRoot') ?? document.body;
    }

    // The biggest element that still holds just this one item picture.
    function manageHeader(img, root){
        let el = img;
        for (let depth = 0; depth < 8 && el.parentElement != null && el.parentElement !== root && el.parentElement !== document.body
             && el.parentElement.querySelectorAll(MANAGE_IMG).length === 1; depth++){
            el = el.parentElement;
        }
        return el;
    }

    function manageItemId(header){
        let img = header.querySelector(MANAGE_IMG);
        let match = img != null ? img.src.match(/items\/(\d+)\//) : null;
        return match != null ? parseInt(match[1], 10) : -1;
    }

    function manageInputs(header){
        let root = manageRoot();
        let imgs = manageImages(root);
        let mine = header.querySelector(MANAGE_IMG);
        let at = imgs.indexOf(mine);
        if (mine == null || at < 0){
            return [];
        }
        let next = imgs[at + 1] ?? null;
        return Array.from(root.querySelectorAll('input.input-money')).filter(function(input){
            if (input.closest('[class*=removeAmountInput]') != null){
                return false;
            }
            let after = (mine.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
            let before = next == null || (next.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
            return after && before;
        });
    }

    function scanManageRows(root){
        manageImages(root).forEach(function(img){
            let header = manageHeader(img, root);
            let id = manageItemId(header);
            if (!(id > 0)){
                return;
            }
            if (header.querySelector('.fmh-button') != null){
                refreshRowItemId(header);
                return;
            }
            header.classList.add('tmf-bz-row', 'tmf-mg-row', 'fmh-processed');
            header.dataset.tmfItemId = id;
            let descHost = header.querySelector('[class*=desc___]') ?? header.querySelector('.name-wrap');
            let detailsHost = header.querySelector('[class*=bonuses___]') ?? descHost ?? img.parentElement;
            if (descHost == null){
                descHost = detailsHost;
            }
            const span = buildFillButton(true, 'Update', function(){
                let currentId = manageItemId(header);
                return currentId > 0 ? currentId : id;
            });
            const favBtn = buildFavStar(id, header);
            if (descHost.querySelector('.tmf-fav') == null){
                descHost.append(favBtn);
            }
            placeFillButton(span, detailsHost, null);
            if (autoFillActive){
                enqueueFavouriteRow(header);
            }
        });
    }

    // Re-price one Manage row. A row left at $1 is skipped on purpose (a deliberate dollar
    // listing). Returns 'ok', 'skipped' (nothing changed) or a pricing status such as 'rate-limited'.
    async function updateManageRow(header, itemId, quiet){
        let id = header != null ? manageItemId(header) : -1;
        if (!(id > 0)){
            id = parseInt(itemId, 10);
        }
        if (header == null || !(id > 0)){
            return 'error';
        }
        let inputs = manageInputs(header);
        if (inputs.length === 0){
            // A closed row is opened by you, never by the script.
            if (!quiet){
                showToast('Open this item first (tap its bar), then press Update.');
            }
            return 'closed';
            if (inputs.length === 0){
                if (!quiet){
                    showToast('Open this item first (tap its arrow), then press Update.');
                }
                return 'skipped';
            }
        }
        let visible = inputs.find(function(x){ return x.type !== 'hidden'; }) ?? inputs[0];
        let valueBefore = visible.value;
        let current = parseInt(String(visible.value).replace(/[^0-9]/g, ''), 10);
        if (current === 1){
            if (!quiet){
                showToast('Left at $1: a $1 listing is never updated.');
            }
            return 'dollar';
        }
        let pricing = await fetchPricingForItem(id, true);
        let prices = pricing.prices;
        let status = getPricesStatus(prices);
        if (status !== 'ok'){
            if (!quiet){
                showToast(prices != null && prices.price != null ? String(prices.price) : 'Could not price this item.');
            }
            return status;
        }
        if (!visible.isConnected || manageItemId(header) !== id || visible.value !== valueBefore){
            if (!quiet){
                showToast('This row changed while its price was loading, so it was left alone.');
            }
            return 'error';
        }
        let price = GetPrice(prices, pricing.formula);
        if (price === current){
            // Already at the price the settings give: nothing to change or save.
            await checkNpcPrice(header, id, price, quiet);
            return 'same';
        }
        inputs.forEach(function(x){ x.value = price; });
        inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
        await checkNpcPrice(header, id, price, quiet);
        return 'ok';
    }

    let manageUpdating = false;
    let manageStopRequested = false;

    // Row cues while Update all / Fill All work: a green frame on the item being priced (amber while
    // waiting out the API limit), then a coloured bar on the left of each finished row: green
    // updated, grey left alone ($1 or excluded), red failed or not opened.
    function markRow(el, state){
        if (el == null){
            return;
        }
        el.classList.remove('tmf-row-busy', 'tmf-row-wait', 'tmf-row-done', 'tmf-row-skip', 'tmf-row-fail');
        el.querySelectorAll(':scope > .tmf-rowbar').forEach(function(bar){ bar.remove(); });
        if (state != null){
            el.classList.add('tmf-row-' + state);
        }
        let colours = { done: '#4cc38a', skip: '#85858b', fail: '#e5484d' };
        if (colours[state] != null){
            // A real 4px strip with its styles set inline: Torn's own CSS cannot stretch it into a
            // block that covers the row.
            let bar = document.createElement('span');
            bar.className = 'tmf-rowbar';
            [['position', 'absolute'], ['display', 'block'], ['left', '0'], ['top', '0'], ['bottom', '0'],
             ['width', '4px'], ['min-width', '4px'], ['max-width', '4px'], ['height', 'auto'],
             ['margin', '0'], ['padding', '0'], ['border', '0'], ['float', 'none'], ['flex', '0 0 4px'],
             ['z-index', '5'], ['pointer-events', 'none'], ['background', colours[state]]
            ].forEach(function(pair){ bar.style.setProperty(pair[0], pair[1], 'important'); });
            el.appendChild(bar);
        }
    }

    function clearRowMarks(){
        document.querySelectorAll('.tmf-row-busy, .tmf-row-wait, .tmf-row-done, .tmf-row-skip, .tmf-row-fail').forEach(function(el){
            markRow(el, null);
        });
        document.querySelectorAll('.tmf-rowbar').forEach(function(bar){ bar.remove(); });
    }

    // Brings the working row on screen if it is out of view, so you can follow along.
    function followRow(el){
        let rect = el.getBoundingClientRect();
        if (rect.top < 90 || rect.bottom > window.innerHeight - 140){
            try {
                el.scrollIntoView({ block: 'center', behavior: 'smooth' });
            } catch (error) {
                // Old webview: stay where we are.
            }
        }
    }

    // The Update all button doubles as the progress readout: its label and a fill that grows left
    // to right ("Stop 12/120", "Waiting 23s 12/120").
    let manageProgressText = '';
    function setUpdateAllProgress(position, total){
        manageProgressText = total > 0 ? position + '/' + total : '';
        let pct = total > 0 ? Math.round((position - 1) / total * 100) : 0;
        document.querySelectorAll('.tmf-update-all').forEach(function(el){ el.style.setProperty('--tmf-pct', pct + '%'); });
        setUpdateAllLabel(total > 0 ? 'Working ' + manageProgressText : 'Working...');
    }

    // Update all remembers how many rows of each item it has already finished (kept 30 minutes), so a
    // run that is stopped, interrupted or reloaded carries on where it left off instead of
    // starting over. A run that gets all the way through forgets it again.
    const UPDATE_PROGRESS_KEY = "freaky-market-helper-update-progress";
    const UPDATE_PROGRESS_TTL_MS = 30 * 60 * 1000;
    // Waits before retrying after the API limit is hit: 10s, 20s, 40s, then a minute each time
    // (the limit refreshes every minute), for as long as it takes.
    const RATE_LIMIT_BACKOFF_S = [10, 20, 40, 60];
    const MAX_CONSECUTIVE_LIMIT_WAITS = 40;

    // What the saved place is only good for while the prices would come out the same: a changed
    // formula, rounding or $1 mode means every item has to be checked again.
    function updateSettingsSignature(){
        return [bazaarDeltaRaw, roundingStep, roundingDir].join('|');
    }

    function loadUpdateProgress(){
        try {
            let saved = JSON.parse(localStorage.getItem(UPDATE_PROGRESS_KEY) ?? "null");
            if (saved != null && Array.isArray(saved.done) && Date.now() - Number(saved.t) < UPDATE_PROGRESS_TTL_MS
                && saved.sig === updateSettingsSignature()){
                return new Map(saved.done); // throws on the plain ids saved before 1.7.10: those start over
            }
        } catch (error) {
            // Unreadable or blocked storage: start from the top.
        }
        return new Map();
    }

    function saveUpdateProgress(done){
        try {
            localStorage.setItem(UPDATE_PROGRESS_KEY, JSON.stringify({ t: Date.now(), sig: updateSettingsSignature(), done: Array.from(done) }));
        } catch (error) {
            // Not fatal: the run just can't be resumed after a reload.
        }
    }

    function clearUpdateProgress(){
        try {
            localStorage.removeItem(UPDATE_PROGRESS_KEY);
        } catch (error) {
            // Nothing to clear.
        }
    }

    // ---- Select all (Add Items) -------------------------------------------------------------
    // Prices and fills every row that is showing, top to bottom, exactly as ticking each row's
    // select box would. With a category tab open that is just that tab's items. When every
    // showing row is already filled, the same button clears them again.
    let selectAllRunning = false;
    let selectAllStop = false;
    let selectAllProgress = '';

    // ---- Keeping the buttons honest, and checking rows ---------------------------------------
    // What the row's boxes hold right now: the amount (if it has an amount box) and the price.
    function rowSnapshot(row){
        let button = row.querySelector('.fmh-button');
        if (button == null){
            return null;
        }
        let info = findInfoRow(button);
        let amountInputs = info != null ? rowAmountInputs(info).filter(function(x){ return x.type !== 'hidden'; }) : [];
        let priceGroup = button.closest('.input-money-group');
        let priceHost = priceGroup ?? findRowWrapper(button) ?? button.parentNode;
        let priceInputs = Array.from(priceHost.querySelectorAll('input.input-money')).filter(function(x){ return x.type !== 'hidden'; });
        let digits = function(x){ return parseInt(String(x.value).replace(/[^0-9]/g, ''), 10); };
        let amount = amountInputs.length > 0 ? digits(amountInputs[0]) : null;
        let price = priceInputs.length > 0 ? digits(priceInputs[0]) : null;
        let box = null;
        if (info != null && amountInputs.length === 0){
            box = info.querySelector('[class^=checkboxWrapper___] > [class^=checkboxContainer___] [type=checkbox]');
        }
        return {
            button: button,
            hasAmountBox: amountInputs.length > 0,
            hasAmount: amountInputs.length > 0 && amount > 0,
            ticked: box != null && box.checked,
            hasPrice: price != null && price > 0
        };
    }

    // Torn has its own Select All / Clear all links and clears an amount without telling us. When a
    // row says "Clear" but its amount box is empty, Torn no longer has that row selected, so the
    // button goes back to "Fill" and the two stay in step.
    function reconcileRows(){
        if (isBazaarPage && getCurrentPage() === pages.ViewItems){
            return;
        }
        document.querySelectorAll('.fmh-processed[data-tmf-item-id]').forEach(function(row){
            let snap = rowSnapshot(row);
            if (snap == null || !snap.hasAmountBox){
                return;
            }
            let flagged = snap.button.getAttribute('data-action-flag');
            if (flagged === 'clear' && !snap.hasAmount){
                setActionFlag(snap.button, 'fill');
            }
        });
    }

    let reconcileTimer = null;
    document.addEventListener('click', function(event){
        // Only real presses on Torn's own page, never our controls.
        if (!event.isTrusted || (event.target.closest && event.target.closest('[class^=tmf-], [class*=" tmf-"], .fmh-button, .fmh-btn')) ){
            return;
        }
        clearTimeout(reconcileTimer);
        reconcileTimer = setTimeout(reconcileRows, 400);
    }, true);

    // "Check rows": a read-only look at every row showing, to find the one that makes Torn say
    // "Missing price" - an amount (or a ticked box) with no price next to it.
    function checkRows(){
        clearRowMarks();
        let rows = Array.from(document.querySelectorAll('.fmh-processed[data-tmf-item-id]')).filter(isRowShown);
        let problems = [];
        rows.forEach(function(row){
            let snap = rowSnapshot(row);
            if (snap == null){
                return;
            }
            if ((snap.hasAmount || snap.ticked) && !snap.hasPrice){
                problems.push(row);
            }
        });
        problems.forEach(function(row){ markRow(row, 'fail'); });
        if (problems.length === 0){
            showToast('Checked ' + rows.length + ' rows: every row with an amount has a price.');
            return;
        }
        followRow(problems[0]);
        showToast(problems.length + (problems.length === 1 ? ' row has' : ' rows have') + ' an amount but no price (marked in red). Fill them or clear their amount.');
    }

    function selectAllRows(){
        return Array.from(document.querySelectorAll('.fmh-processed[data-tmf-item-id]')).filter(function(row){
            let id = parseInt(row.dataset.tmfItemId, 10);
            return isRowShown(row) && !excluded.has(id) && row.querySelector('.fmh-button') != null;
        });
    }

    // Select all and Clear all are two buttons sharing one runner. The running one shows the
    // progress; the other keeps its name, so neither ever turns into the other.
    let selectAllClearing = false;
    function setSelectAllLabel(text){
        let selector = selectAllClearing ? '.tmf-clear-all' : '.tmf-select-all';
        document.querySelectorAll(selector + ' .tmf-report-label').forEach(function(el){ el.textContent = text; });
    }

    function refreshSelectAllLabel(){
        if (selectAllRunning){
            return;
        }
        document.querySelectorAll('.tmf-select-all .tmf-report-label').forEach(function(el){ el.textContent = 'Select all'; });
        document.querySelectorAll('.tmf-clear-all .tmf-report-label').forEach(function(el){ el.textContent = 'Clear all'; });
    }

    function pressSelectRow(clearing){
        if (!selectAllRunning){
            selectAllVisible(clearing);
        } else if (selectAllClearing === clearing){
            pressNext();
        } else {
            showToast((selectAllClearing ? 'Clear all' : 'Select all') + ' is going. Press Next to carry on, or Stop.');
        }
    }

    async function selectAllVisible(clearing){
        if (selectAllRunning){
            return;
        }
        if (autoFillActive){
            showToast('Fill favourites is running. Stop it first.');
            return;
        }
        if (manageUpdating){
            showToast('Another run is going. Press Next to carry on, or Stop.');
            return;
        }
        if (!clearing){
            checkApiKey();
            if (needsTornApiKey() && !hasUsableApiKey()){
                showToast('A public Torn API key is needed for this price source. Add one in Settings.');
                return;
            }
        }
        let rows = selectAllRows();
        if (rows.length === 0){
            showToast('No items showing.');
            return;
        }
        let flag = clearing ? 'clear' : 'fill';
        let todo = rows.filter(function(row){
            return row.querySelector('.fmh-button').getAttribute('data-action-flag') === flag && (clearing || !isEquippedRow(row));
        });
        if (todo.length === 0){
            let note = equippedNote(rows);
            showToast(clearing ? 'Nothing to clear.' : (note !== '' ? 'Nothing left to fill, ' + note + '.' : 'Everything showing is already filled.'));
            return;
        }
        selectAllRunning = true;
        selectAllClearing = clearing;
        selectAllStop = false;
        syncStopRow();
        clearRowMarks();
        let counts = { ok: 0, skipped: 0, failed: 0 };
        let finished = true;
        let ui = {
            label: setSelectAllLabel,
            stopped: function(){ return selectAllStop; },
            progress: function(){ return selectAllProgress; }
        };
        try {
            let limitWaits = 0;
            for (let i = 0; i < todo.length && !selectAllStop; i++){
                let row = todo[i];
                if (!isRowShown(row)){
                    continue;   // the tab changed under us: leave rows that are no longer showing
                }
                let id = parseInt(row.dataset.tmfItemId, 10);
                let button = row.querySelector('.fmh-button');
                if (button == null || button.getAttribute('data-action-flag') !== flag){
                    continue;
                }
                selectAllProgress = (i + 1) + '/' + todo.length;
                setSelectAllLabel('Working ' + selectAllProgress);
                markRow(row, 'busy');
                followRow(row);
                let status;
                try {
                    status = await performFill(button, id, false);
                } catch (error) {
                    console.error("[FreakyMarketHelper] Select all / Clear all failed for item " + id + ":", error);
                    status = 'error';
                }
                if (status === 'rate-limited'){
                    limitWaits++;
                    if (limitWaits > MAX_CONSECUTIVE_LIMIT_WAITS){
                        finished = false;
                        showToast('Still rate limited after a long wait. Press Select all to continue.');
                        break;
                    }
                    showToast('API limit reached. Wait a few seconds, then press Next to try this item again.');
                    markRow(row, 'wait');
                    let goOn = await awaitStep(setSelectAllLabel, 'Next (retry)');
                    markRow(row, 'busy');
                    if (!goOn){
                        finished = false;
                        break;
                    }
                    i--;
                    continue;
                }
                limitWaits = 0;
                if (status === 'invalid-key'){
                    finished = false;
                    markRow(row, 'fail');
                    showToast('Your API key was rejected. Check it in the settings.');
                    break;
                }
                if (status === 'ok'){ counts.ok++; markRow(row, 'done'); }
                else if (status === 'skipped'){ counts.skipped++; markRow(row, 'skip'); }
                else { counts.failed++; markRow(row, 'fail'); }
                if (i < todo.length - 1 && !selectAllStop){
                    let goOn = await awaitStep(setSelectAllLabel, 'Next ' + selectAllProgress);
                    if (!goOn){
                        break;
                    }
                }
            }
            finished = finished && !selectAllStop;
        } finally {
            selectAllRunning = false;
            selectAllProgress = '';
            syncStopRow();
            document.querySelectorAll('.tmf-row-busy, .tmf-row-wait').forEach(function(el){ markRow(el, null); });
            refreshSelectAllLabel();
        }
        let parts = [(clearing ? 'Cleared ' : 'Selected ') + counts.ok];
        if (counts.skipped > 0){ parts.push(counts.skipped + ' left out by your quantity setting'); }
        if (!clearing && equippedNote(rows) !== ''){ parts.push(equippedNote(rows)); }
        if (counts.failed > 0){ parts.push(counts.failed + ' failed (press again to retry them)'); }
        showToast((finished ? '' : 'Paused. ') + parts.join(', ') + '.');
    }

    // Update every listing on the Manage page, one after another, leaving $1 listings and
    // excluded items alone. Pressing the button again while it runs stops it (the progress is
    // kept, so pressing it once more continues). When the API limit is hit it waits for the limit
    // to refresh and carries on with the same item, for as long as it takes.
    async function updateAllManage(){
        if (manageUpdating){
            return;
        }
        if (autoFillActive || selectAllRunning){
            showToast('Another run is going. Press Next to carry on, or Stop.');
            return;
        }
        checkApiKey();
        if (needsTornApiKey() && !hasUsableApiKey()){
            showToast('A public Torn API key is needed for this price source. Add one in Settings.');
            return;
        }
        manageUpdating = true;
        manageStopRequested = false;
        syncStopRow();
        setUpdateAllLabel('Working...');
        let done = loadUpdateProgress();
        clearRowMarks();
        let counts = { ok: 0, same: 0, dollar: 0, excluded: 0, skipped: 0, failed: 0, resumed: 0 };
        let finished = false;
        let total = 0;
        let position = 0;
        try {
            let root = manageRoot();
            let listHeaders = function(){
                return manageImages(root).map(function(img){ return manageHeader(img, root); });
            };
            let headers = listHeaders();
            total = headers.length;
            // Several rows can hold the same item: skip it only when an earlier run finished them all.
            let showing = new Map();
            headers.forEach(function(h){ let id = manageItemId(h); showing.set(id, (showing.get(id) ?? 0) + 1); });
            let doneEarlier = new Set([...showing.keys()].filter(function(id){ return done.get(id) >= showing.get(id); }));
            let finishedRows = new Map();
            let rememberDone = function(id){
                finishedRows.set(id, (finishedRows.get(id) ?? 0) + 1);
                done.set(id, finishedRows.get(id));
                saveUpdateProgress(done);
            };
            let alreadyDone = headers.filter(function(h){ return doneEarlier.has(manageItemId(h)); }).length;
            if (total > 0 && alreadyDone === total){
                // Everything showing was done by an earlier run: start a fresh one.
                done = new Map();
                doneEarlier.clear();
                clearUpdateProgress();
                alreadyDone = 0;
            }
            if (alreadyDone > 0){
                showToast('Continuing: ' + alreadyDone + ' of ' + total + ' items were already updated, skipping those.');
            }
            let limitWaits = 0;
            let completed = true;
            let visited = new Set();
            let closedTries = new Map();
            // Top to bottom through every listing. A second look at the end picks up any item
            // Torn drew late, so nothing in the bazaar is left unchecked.
            for (let pass = 0; pass < 4 && completed && !manageStopRequested; pass++){
                if (pass > 0){
                    headers = listHeaders().filter(function(h){ return !visited.has(h); });
                    if (headers.length === 0){
                        break;
                    }
                    total += headers.length;
                    doneEarlier.clear(); // late rows are new, even when their item was done before
                    // The first late item needs its own press, like every other item.
                    if (!await awaitStep(setUpdateAllLabel, 'Next ' + manageProgressText)){
                        completed = false;
                        break;
                    }
                }
                for (let i = 0; i < headers.length && !manageStopRequested; i++){
                    position++;
                    let header = headers[i];
                    if (!header.isConnected){
                        continue;
                    }
                    let id = manageItemId(header);
                    visited.add(header);
                    setUpdateAllProgress(position, total);
                    if (doneEarlier.has(id)){
                        counts.resumed++;
                        markRow(header, 'done');
                        continue;
                    }
                    if (excluded.has(id)){
                        counts.excluded++;
                        markRow(header, 'skip');
                        continue;
                    }
                    markRow(header, 'busy');
                    followRow(header);
                    let status;
                    try {
                        status = await updateManageRow(header, id, true);
                    } catch (error) {
                        console.error("[FreakyMarketHelper] Update failed for item " + id + ":", error);
                        status = 'error';
                    }
                    if (status === 'closed'){
                        closedTries.set(header, (closedTries.get(header) ?? 0) + 1);
                        if (closedTries.get(header) === 1){
                            showToast('Open this item yourself (tap its bar), then press Next.');
                            markRow(header, 'wait');
                            let goOn = await awaitStep(setUpdateAllLabel, 'Next (open it) ' + manageProgressText);
                            markRow(header, 'busy');
                            if (!goOn){
                                completed = false;
                                break;
                            }
                            visited.delete(header);
                            position--;
                            i--;
                            continue;
                        }
                        counts.skipped++;
                        markRow(header, 'fail');
                        if (i < headers.length - 1 && !manageStopRequested){
                            let goOn = await awaitStep(setUpdateAllLabel, 'Next ' + manageProgressText);
                            if (!goOn){
                                completed = false;
                                break;
                            }
                        }
                        continue;
                    }
                    if (status === 'rate-limited'){
                        limitWaits++;
                        if (limitWaits > MAX_CONSECUTIVE_LIMIT_WAITS){
                            completed = false;
                            showToast('Still rate limited after a long wait. Progress is saved: press Update all to continue.');
                            break;
                        }
                        showToast('API limit reached. Wait a few seconds, then press Next to try this item again.');
                        markRow(header, 'wait');
                        let goOn = await awaitStep(setUpdateAllLabel, 'Next (retry) ' + manageProgressText);
                        markRow(header, 'busy');
                        if (!goOn){
                            completed = false;
                            break;
                        }
                        visited.delete(header);
                        position--;
                        i--;
                        continue;
                    }
                    limitWaits = 0;
                    if (status === 'invalid-key'){
                        completed = false;
                        markRow(header, 'fail');
                        showToast('Your API key was rejected. Check it in the settings.');
                        break;
                    }
                    if (status === 'ok'){ counts.ok++; rememberDone(id); markRow(header, 'done'); }
                    else if (status === 'same'){ counts.same++; rememberDone(id); markRow(header, 'done'); }
                    else if (status === 'dollar'){ counts.dollar++; rememberDone(id); markRow(header, 'skip'); }
                    else if (status === 'skipped'){ counts.skipped++; markRow(header, 'fail'); }
                    else { counts.failed++; markRow(header, 'fail'); }
                    if (!manageStopRequested && (i < headers.length - 1 || pass < 3)){
                        let more = i < headers.length - 1;
                        if (more){
                            let goOn = await awaitStep(setUpdateAllLabel, 'Next ' + manageProgressText);
                            if (!goOn){
                                completed = false;
                                break;
                            }
                        }
                    }
                }
            }
            finished = completed && !manageStopRequested;
        } finally {
            manageUpdating = false;
            syncStopRow();
            manageProgressText = '';
            document.querySelectorAll('.tmf-update-all').forEach(function(el){ el.style.setProperty('--tmf-pct', '0%'); });
            document.querySelectorAll('.tmf-row-busy, .tmf-row-wait').forEach(function(el){ markRow(el, null); });
            setUpdateAllLabel('Update all');
        }
        let parts = ['Updated ' + counts.ok];
        if (counts.same > 0){ parts.push(counts.same + ' already up to date'); }
        if (counts.resumed > 0){ parts.push(counts.resumed + ' done earlier'); }
        if (counts.dollar > 0){ parts.push(counts.dollar + ' left at $1'); }
        if (counts.excluded > 0){ parts.push(counts.excluded + ' excluded'); }
        if (counts.skipped > 0){ parts.push(counts.skipped + ' not opened'); }
        if (counts.failed > 0){ parts.push(counts.failed + ' failed (press Update all again to retry them)'); }
        if (finished){
            showToast(parts.join(', ') + '. Scroll down to load any more of your items and press Update all again for those. Press Save changes to keep them.');
        } else {
            showToast('Paused at item ' + position + ' of ' + total + '. ' + parts.join(', ') + '. Press Update all to continue.');
        }
    }

    function setUpdateAllLabel(text){
        document.querySelectorAll('.tmf-update-all .tmf-report-label').forEach(function(el){ el.textContent = text; });
    }

    // The panel only shows what the current page can use: Update all on Manage, the session receipt
    // and the $1 mode on Add Items (nothing is recorded or listed anywhere else).
    function syncPanelForPage(){
        let page = getCurrentPage();
        let manage = isBazaarPage && page === pages.ViewItems;
        let setShown = function(selector, show){
            document.querySelectorAll(selector).forEach(function(el){ el.style.display = show ? '' : 'none'; });
        };
        setShown('.tmf-update-all', manage);
        setShown('.tmf-fillall-report:not(.tmf-update-all):not(.tmf-step-stop)', page === pages.AddItems);   // includes Check rows
        setShown('.tmf-fillall-dollar', page === pages.AddItems);
        let browsing = isBrowsingBazaar();
        setShown('.tmf-shop-toggle', browsing);
        setShown('.tmf-shop-pictures', browsing && shopListOn);
        setShown('.tmf-fillall-btn, .tmf-quick-toggle', !browsing);   // nothing to fill in someone's bazaar
        updateAutoFillUI();
        refreshSelectAllLabel();
        syncStopRow();
    }

    // ---- Session receipt ---------------------------------------------------------------------
    // Every successful fill on Add Items is written to a ledger, and the receipt adds it up. The
    // script cannot know what you paid for an item, so "profit/loss" is measured against each
    // item's market reference (the average sale price, or Torn's market value) — the question
    // answered is "am I listing above or below the market, after tax?".
    function loadSession(){
        // The receipt lives in memory only: every page load starts a fresh one, and any ledger a
        // previous version left in storage is deleted so nothing lingers.
        try {
            localStorage.removeItem(sessionKey);
        } catch (error) {
            // Blocked storage: nothing to clean up.
        }
        return { start: Date.now(), items: {} };
    }

    function saveSession(){
        updateReportBadge();
    }

    function updateReportBadge(){
        let count = Object.keys(session.items).length;
        document.querySelectorAll('.tmf-report-count').forEach(function(el){
            el.textContent = count > 0 ? String(count) : '';
        });
    }

    function removeListing(itemId){
        let id = parseInt(itemId, 10);
        if (session.items[id] != null){
            delete session.items[id];
            saveSession();
        }
    }

    function readRowName(wrapper, itemId){
        let nameWrap = wrapper != null ? wrapper.querySelector('.name-wrap') : null;
        if (nameWrap != null){
            // The bazaar row's name box also holds the "xN" count; leave that out.
            // The row's name box repeats the count ("x3") around the name; the name itself has its own span.
            let nameSpan = nameWrap.querySelector('.t-overflow');
            if (nameSpan != null && nameSpan.textContent.trim() !== ''){
                return nameSpan.textContent.trim();
            }
            let copy = nameWrap.cloneNode(true);
            copy.querySelectorAll('.t-hide').forEach(function(el){ el.remove(); });
            let named = copy.textContent.trim();
            if (named !== ''){
                return named;
            }
        }
        let nameEl = wrapper != null ? (wrapper.querySelector('[class*=itemName___]') ?? wrapper.querySelector('[class*=name___]')) : null;
        let text = nameEl != null ? nameEl.textContent.trim() : '';
        if (text === '' && wrapper != null){
            let img = wrapper.querySelector('img[alt]');
            text = img != null ? (img.getAttribute('alt') ?? '').trim() : '';
        }
        return text !== '' ? text : 'Item #' + itemId;
    }

    // How many units the row is now set to list. Torn clamps an over-large amount to what you own
    // a moment after the input event, so the read waits a frame; if the value still looks
    // unclamped, the row's own "xN" count is used, and a single-copy row is 1 by definition.
    async function readListedQuantity(target){
        let parentRow = findInfoRow(target);
        if (parentRow == null){
            return 1;
        }
        let input = rowAmountInputs(parentRow)[0] ?? null;
        if (input == null){
            return 1;
        }
        await nextFrame();
        let value = parseInt(String(input.value).replace(/[^\d]/g, ''), 10);
        if (!isNaN(value) && value > 0 && value < 1e9){
            return value;
        }
        let match = String(parentRow.textContent).match(/\bx\s?(\d[\d,]*)/i);
        let parsed = match != null ? parseInt(match[1].replace(/,/g, ''), 10) : NaN;
        return !isNaN(parsed) && parsed > 0 ? parsed : 1;
    }

    async function recordListing(target, itemId, price, fill){
        let id = parseInt(itemId, 10);
        if (isNaN(id) || id <= 0){
            return;
        }
        let wrapper = findRowWrapper(target);
        let reference = null;
        let referenceLabel = null;
        if (fill != null){
            if (fill.average != null){
                reference = fill.average;
                referenceLabel = 'Average sale price';
            } else if (fill.label === 'Average sale price' || fill.label === 'Market value'){
                reference = fill.base;
                referenceLabel = fill.label;
            }
        }
        session.items[id] = {
            id: id,
            name: readRowName(wrapper, id),
            quantity: await readListedQuantity(target),
            price: price,
            reference: reference,
            referenceLabel: referenceLabel,
            taxFactor: marketTaxFactor,
            npc: npcSellPriceSync(id),
            npcShop: npcShopSync(id),
            ts: Date.now()
        };
        saveSession();
    }

    function money(value){
        return '$' + formatNumberWithCommas(Math.round(value));
    }

    function signedMoney(value){
        return (value < 0 ? '-' : '+') + money(Math.abs(value));
    }

    // Totals over the whole ledger. Items with no market reference (a bazaar-only price, say)
    // count towards the listed totals but stay out of the market comparison.
    function sessionTotals(){
        let totals = { items: 0, units: 0, listed: 0, net: 0, refItems: 0, refUnits: 0, refValue: 0, refNet: 0 };
        Object.values(session.items).forEach(function(entry){
            let line = entry.quantity * entry.price;
            totals.items += 1;
            totals.units += entry.quantity;
            totals.listed += line;
            let factor = entry.taxFactor ?? 0.95;
            totals.net += line * factor;
            if (entry.reference != null){
                totals.refItems += 1;
                totals.refUnits += entry.quantity;
                totals.refValue += entry.quantity * entry.reference;
                totals.refNet += line * factor;
            }
        });
        totals.diff = totals.refNet - totals.refValue;
        return totals;
    }

    // "-$2 (-0.3%)": the dollar figure is rounded for display, so the percentage is what shows
    // how small a gap really is.
    function diffLabel(totals){
        let pct = totals.refValue > 0 ? (totals.diff / totals.refValue) * 100 : 0;
        return signedMoney(totals.diff) + ' (' + (pct < 0 ? '' : '+') + pct.toFixed(1) + '%)';
    }

    function receiptText(){
        let entries = Object.values(session.items).sort(function(a, b){ return a.ts - b.ts; });
        let totals = sessionTotals();
        let lines = ['Freaky Market Helper receipt', new Date(session.start).toLocaleString() + ' - now', ''];
        entries.forEach(function(e){
            lines.push(e.name + ': ' + e.quantity + ' x ' + money(e.price) + ' = ' + money(e.quantity * e.price));
        });
        lines.push('', 'Items: ' + totals.items + '  Units: ' + formatNumberWithCommas(totals.units),
                   'Listed total: ' + money(totals.listed), 'After tax: ' + money(totals.net));
        if (totals.refItems > 0){
            lines.push('Market reference: ' + money(totals.refValue), 'Net vs market: ' + diffLabel(totals));
        }
        return lines.join('\n');
    }

    function renderReceipt(){
        let entries = Object.values(session.items).sort(function(a, b){ return a.ts - b.ts; });
        if (entries.length === 0){
            return '<div class="tmf-receipt tmf-receipt-empty">Nothing listed yet this session.<br>Fill or tick an item on Add Items and it shows up here.</div>';
        }
        let totals = sessionTotals();
        let html = '<div class="tmf-receipt"><div class="tmf-receipt-hero">' +
                '<div class="tmf-rcap">Listed total</div><div class="tmf-rbig">' + money(totals.listed) + '</div>' +
                '<div class="tmf-receipt-stats">' +
                '<div><div class="tmf-rcap">After tax</div><div class="tmf-rval">' + money(totals.net) + '</div></div>' +
                '<div><div class="tmf-rcap">Items / units</div><div class="tmf-rval">' + totals.items + ' / ' + formatNumberWithCommas(totals.units) + '</div></div>';
        if (totals.refItems > 0){
            html += '<div><div class="tmf-rcap">vs market</div><div class="tmf-rval ' + (totals.diff >= 0 ? 'tmf-receipt-gain' : 'tmf-receipt-loss') + '">' + diffLabel(totals) + '</div></div>';
        }
        html += '</div></div><div class="tmf-receipt-list">';
        entries.forEach(function(e){
            let delta = '';
            if (e.reference != null && e.reference > 0){
                let pct = (e.price / e.reference - 1) * 100;
                delta = '<div class="tmf-rdelta ' + (pct >= 0 ? 'tmf-receipt-gain' : 'tmf-receipt-loss') + '">' + (pct >= 0 ? '+' : '') + pct.toFixed(1) + '%</div>';
            }
            html += '<div class="tmf-ritem"><div class="tmf-rleft"><div class="tmf-rname">' + escapeHtml(e.name) + '</div>' +
                    '<div class="tmf-rsub">' + formatNumberWithCommas(e.quantity) + ' &times; ' + money(e.price) + '</div></div>' +
                    '<div class="tmf-rleader"></div><div class="tmf-rright"><div class="tmf-rtotal">' + money(e.quantity * e.price) + '</div>' + delta + '</div></div>';
        });
        html += '</div>';
        let belowNpc = entries.filter(function(e){
            return e.npc != null && e.npc > 0 && e.npc > e.price * (e.taxFactor ?? 0.95);
        });
        if (belowNpc.length > 0){
            html += '<div class="tmf-receipt-warn"><b>&#9888; ' + belowNpc.length + (belowNpc.length === 1 ? ' item' : ' items') + ' below NPC price</b>' +
                    escapeHtml(belowNpc.map(function(e){ return e.name + ' (NPC ' + (e.npcShop != null ? e.npcShop + ' ' : '') + money(e.npc) + ')'; }).join(', ')) + '</div>';
        }
        html += '</div><div class="tmf-receipt-note">Percentages compare each listing to its market reference (average sale price, or Torn market value). Your purchase cost isn&rsquo;t known to the script. The 5% Item Market tax means breaking even takes about +5.3% over the reference; the bazaar has no tax.</div>';
        return html;
    }

    function openReportModal(){
        let overlay = document.querySelector('.tmf-report-overlay');
        if (overlay == null){
            overlay = document.createElement('div');
            overlay.className = 'tmf-modal-overlay tmf-report-overlay';
            document.body.appendChild(overlay);
            overlay.addEventListener('click', function(event){
                if (event.target === overlay || (event.target.closest && event.target.closest('.tmf-modal-close') != null)){
                    overlay.classList.remove('tmf-modal-overlay--open');
                } else if (event.target.classList.contains('tmf-report-reset')){
                    session = { start: Date.now(), items: {} };
                    saveSession();
                    openReportModal();
                } else if (event.target.classList.contains('tmf-report-copy')){
                    let text = receiptText();
                    let done = function(){ showToast('Receipt copied.'); };
                    try {
                        navigator.clipboard.writeText(text).then(done, function(){ showToast('Could not copy the receipt.'); });
                    } catch (error) {
                        showToast('Could not copy the receipt.');
                    }
                }
            });
        }
        overlay.innerHTML =
            '<div class="tmf-modal">' +
                '<h3>Session receipt<span class="tmf-modal-close" title="Close">' + svgIcon('x') + '</span></h3>' +
                '<p class="tmf-modal-sub">Since ' + escapeHtml(new Date(session.start).toLocaleString()) + '</p>' +
                renderReceipt() +
                '<div class="tmf-modal-actions">' +
                    '<button type="button" class="tmf-report-reset">New session</button>' +
                    '<button type="button" class="tmf-report-copy">Copy</button>' +
                    '<button type="button" class="tmf-modal-cancel tmf-modal-close">Close</button>' +
                '</div>' +
            '</div>';
        overlay.classList.add('tmf-modal-overlay--open');
    }

    // ---- "What's new" popup ----------------------------------------------------------------

    function compareVersions(left, right){
        let leftParts = String(left).split('.').map(function(part){ return parseInt(part, 10) || 0; });
        let rightParts = String(right).split('.').map(function(part){ return parseInt(part, 10) || 0; });
        for (let i = 0; i < Math.max(leftParts.length, rightParts.length); i++){
            let difference = (leftParts[i] ?? 0) - (rightParts[i] ?? 0);
            if (difference !== 0){
                return difference < 0 ? -1 : 1;
            }
        }
        return 0;
    }

    function maybeShowChangelog(){
        let lastSeen;
        try {
            lastSeen = localStorage.getItem(lastSeenVersionKey);
        } catch (error) {
            return;
        }
        if (lastSeen === SCRIPT_VERSION){
            return;
        }
        // No stored version means one of two things: a brand-new install, or — far more often,
        // because this is the first release to carry the popup — a long-standing user whose key
        // simply never existed. The two are indistinguishable from here, so the notes get shown
        // rather than swallowed. Staying silent would hide this release from everyone who
        // already had the script.
        let unseen = lastSeen == null
            ? CHANGELOG
            : CHANGELOG.filter(function(release){ return compareVersions(release.version, lastSeen) > 0; });
        // Silent releases wait for the menu: they never open the popup, and stay out of it when
        // another release does.
        unseen = unseen.filter(function(release){ return !release.silent; });
        if (unseen.length === 0){
            rememberChangelogSeen();
            return;
        }
        openChangelogModal(unseen);
    }

    function rememberChangelogSeen(){
        try {
            localStorage.setItem(lastSeenVersionKey, SCRIPT_VERSION);
        } catch (error) {
            // A blocked localStorage only means the popup returns on the next page load.
        }
    }

    // Entries are literals defined in this file, so their inline markup is intentional.
    function renderChangelogRelease(release, index){
        return '<div class="tmf-changelog-release">' +
                   '<div class="tmf-changelog-ver"><b>v' + release.version + '</b>' +
                       (index === 0 ? '<span class="tmf-changelog-badge">new</span>' : '') +
                       '<span class="tmf-changelog-date">' + release.date + '</span>' +
                   '</div>' +
                   '<ul class="tmf-changelog-items">' +
                       release.changes.map(function(change){ return '<li>' + change + '</li>'; }).join('') +
                   '</ul>' +
               '</div>';
    }

    function openChangelogModal(releases){
        if (releases.length === 0){
            return;
        }
        let overlay = document.querySelector('.tmf-changelog-overlay');
        if (overlay == null){
            overlay = document.createElement('div');
            // Borrows the settings modal's chrome, so the popup needs no layout of its own.
            overlay.className = 'tmf-modal-overlay tmf-changelog-overlay';
            document.body.appendChild(overlay);
        }
        overlay.innerHTML =
            '<div class="tmf-modal">' +
                '<h3>Freaky Market Helper v' + SCRIPT_VERSION + ' — what&rsquo;s new' +
                    '<span class="tmf-modal-close" title="Close">' + svgIcon('x') + '</span>' +
                '</h3>' +
                releases.map(renderChangelogRelease).join('') +
                '<div class="tmf-modal-actions">' +
                    '<button type="button" class="tmf-changelog-settings">Open settings</button>' +
                    '<button type="button" class="tmf-modal-save tmf-changelog-ok">Got it</button>' +
                '</div>' +
            '</div>';

        overlay.querySelector('.tmf-modal-close').addEventListener('click', closeChangelogModal);
        overlay.querySelector('.tmf-changelog-ok').addEventListener('click', closeChangelogModal);
        overlay.querySelector('.tmf-changelog-settings').addEventListener('click', function(){
            closeChangelogModal();
            openSettingsModal();
        });
        overlay.addEventListener('click', function(event){ if (event.target === overlay){ closeChangelogModal(); } });
        overlay.classList.add('tmf-modal-overlay--open');
    }

    // Dismissing by any route counts as read — the popup must never nag.
    function closeChangelogModal(){
        let overlay = document.querySelector('.tmf-changelog-overlay');
        if (overlay != null){
            overlay.classList.remove('tmf-modal-overlay--open');
        }
        rememberChangelogSeen();
    }

    // One-click starting points for the price field. The point of each is the plain-words name.
    const PRICE_PRESETS = [
        { label: 'Undercut cheapest', formula: '-1[0]', hint: 'Cheapest listing minus $1 (default)' },
        { label: '5% above avg price', formula: '+5%[avg]', hint: 'Average sale price from the item market, plus 5%' },
        { label: '5% above market value', formula: '+5%[market]', hint: "Torn's market-value figure, plus 5%" },
        { label: 'Break even (avg)', formula: '+5.27%[avg]', hint: 'Average sale price plus 5.27%: after the 5% fee you net just over the average' },
        { label: 'Break even (market value)', formula: '+5.27%[market]', hint: "Torn's market value plus 5.27%: after the 5% fee you net just over it" },
        { label: 'Match median', formula: '[median]', hint: 'Median listing, no discount' },
        { label: 'Undercut bazaars', formula: '-1[bazaar]', hint: 'Cheapest bazaar minus $1' }
    ];

    // The formula in plain words, shown live under the field.
    function describeSetting(setting){
        let raw = String(setting ?? '').trim();
        if (raw === ''){
            return 'Blank: uses the default, cheapest listing minus $1.';
        }
        let root = parseSetting(raw);
        if (root.kind !== 'formula'){
            return 'Combination of ' + collectFormulas(root).length + ' formulas: the ' + (root.combine === 'min' ? 'lowest' : 'highest') + ' price wins.';
        }
        let formula = root.formula;
        let token = bracketToken(formula);
        let base = token === 'market' ? "Torn's market value"
            : isAverageFormula(formula) ? 'the average sale price'
            : isMedianFormula(formula) ? (token.indexOf('bazaar') === 0 ? 'the median bazaar listing' : 'the median listing')
            : sourceOf(formula) === SOURCE_BAZAAR ? (bazaarSelector(formula).kind === 'avg' ? 'the bazaar average' : (bazaarSelector(formula).index === 0 ? 'the cheapest bazaar listing' : 'bazaar listing #' + (bazaarSelector(formula).index + 1)))
            : (listingSlot(formula) === 0 ? 'the cheapest listing' : 'listing #' + (listingSlot(formula) + 1));
        let match = stripDeltaBracket(formula).match(/^([-+]?)(\d+(?:\.\d+)?)(%?)$/);
        if (match == null){
            return 'Price = ' + base + '.';
        }
        let amount = match[3] ? match[2] + '%' : '$' + match[2];
        return 'Price = ' + amount + (match[1] === '-' ? ' below ' : ' above ') + base + '.';
    }

    function ensureSettingsModal(){
        if (document.querySelector('.tmf-settings-overlay') != null){
            return;
        }
        const overlay = document.createElement('div');
        overlay.className = 'tmf-modal-overlay tmf-settings-overlay';
        overlay.innerHTML =
            '<div class="tmf-modal">' +
                '<h3>Freaky Market Helper<span class="tmf-modal-close" title="Close">' + svgIcon('x') + '</span></h3>' +
                '<div class="tmf-tabs">' +
                    '<span class="tmf-tab" data-profile="market">Item Market</span>' +
                    '<span class="tmf-tab" data-profile="bazaar">Bazaar</span>' +
                '</div>' +
                '<p class="tmf-modal-sub tmf-modal-profile-sub"></p>' +
                '<div class="tmf-modal-section">' +
                    '<h4>Pricing</h4>' +
                    '<div class="tmf-chips tmf-price-chips"></div>' +
                    '<input type="text" class="tmf-modal-delta" placeholder="-1[0]" spellcheck="false" autocomplete="off">' +
                    '<div class="tmf-modal-live"></div>' +
                    '<label>Quantity</label>' +
                    '<input type="text" class="tmf-modal-qty" placeholder="max" spellcheck="false" autocomplete="off">' +
                    '<div class="tmf-chips" style="margin-top:6px">' +
                        '<span class="tmf-chip" data-qty="max">All</span>' +
                        '<span class="tmf-chip" data-qty="max-1">Keep 1</span>' +
                        '<span class="tmf-chip" data-qty="1">Just 1</span>' +
                        '<span class="tmf-chip" data-qty="skip">Never</span>' +
                    '</div>' +
                    '<label>Round listed price</label>' +
                    '<select class="tmf-modal-round">' +
                        '<option value="0">Exact (no rounding)</option>' +
                        '<option value="10">To $10</option>' +
                        '<option value="100">To $100</option>' +
                        '<option value="1000">To $1,000</option>' +
                    '</select>' +
                    '<label>Round direction</label>' +
                    '<select class="tmf-modal-round-dir">' +
                        '<option value="nearest">Nearest</option>' +
                        '<option value="down">Always down (undercut)</option>' +
                        '<option value="up">Always up (never below)</option>' +
                    '</select>' +
                '</div>' +
                '<div class="tmf-modal-section">' +
                    '<h4>Torn API</h4>' +
                    '<div class="tmf-modal-key">' +
                        '<input type="password" class="tmf-modal-apikey" placeholder="Public API key (16 characters)" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">' +
                        '<span class="tmf-modal-key-reveal" title="Show the key">Show</span>' +
                    '</div>' +
                    '<p class="tmf-modal-sub">Use a Public key. It is kept only in this browser, never shared, and only used to read item prices from Torn. weav3r.dev (the bazaar price source) is only sent item ids, never your key.</p>' +
                '</div>' +
                '<div class="tmf-modal-section">' +
                    '<h4>Per-category overrides</h4>' +
                    '<div class="tmf-modal-cat-head"><span>Category</span><span>Price</span><span>Quantity</span><span></span></div>' +
                    '<div class="tmf-modal-cats"></div>' +
                    '<button type="button" class="tmf-modal-addcat">+ Add category</button>' +
                    '<button type="button" class="tmf-modal-resetcat" title="Forget cached item categories. Use if Torn recategorised an item and a wrong discount is being applied.">Reset learned categories</button>' +
                    '<button type="button" class="tmf-modal-clearexcl" title="Un-exclude every item marked excluded, including ones not currently on screen.">Clear exclusions</button>' +
                '</div>' +
                '<div class="tmf-modal-actions">' +
                    '<button type="button" class="tmf-modal-cancel">Cancel</button>' +
                    '<button type="button" class="tmf-modal-save">Save</button>' +
                '</div>' +
                '<details class="tmf-modal-help"><summary>Formula cheat sheet</summary>' +
                '<p><b>Shape:</b> a discount, then a source in brackets. <code>+5%[avg]</code> = average sale price plus 5%. <code>-1[0]</code> = cheapest listing minus $1. <code>-1</code> or <code>+5%</code> with no bracket start from the cheapest listing.</p>' +
                '<p><b>Item market:</b> <code>[0]</code> cheapest, <code>[1]</code> 2nd cheapest, <code>[median]</code> median listing, <code>[avg]</code> average sale price (the &ldquo;market price&rdquo; on the market page).</p>' +
                '<p><b>Torn market value:</b> <code>[market]</code>, the item&rsquo;s market-value figure from the item list. It can differ from <code>[avg]</code>; the popup shows which number was used.</p>' +
                '<p><b>Bazaars</b> (weav3r.dev, no key): <code>[bazaar]</code>, <code>[bazaar:2]</code>, <code>[bazaar:avg]</code>, <code>[bazaar:median]</code>.</p>' +
                '<p><b>Combine:</b> <code>-1[bazaar] | -1[0]</code> fills the higher of the two. <code>min(...)</code> fills the lower. Nest them for a range: <code>min(max(-1[0], +10%[avg]), -1[14])</code>. If any source fails, the row is left unfilled.</p>' +
                '<p><b>Quantity:</b> <code>max</code>, <code>max-1</code>, a number, or <code>skip</code>. Category rows use the same syntax and need an API key to be recognised. Leave the price blank to restore <code>-1[0]</code>; blank the key to remove it.</p>' +
                '</details>' +
            '</div>' +
            '<datalist id="tmf-modal-cat-list">' + SETTINGS_CATEGORIES.map(c => '<option value="' + c + '"></option>').join('') + '</datalist>';
        document.body.appendChild(overlay);

        overlay.querySelector('.tmf-modal-close').addEventListener('click', closeSettingsModal);
        overlay.querySelector('.tmf-modal-cancel').addEventListener('click', closeSettingsModal);
        overlay.addEventListener('click', function(event){ if (event.target === overlay){ closeSettingsModal(); } });
        overlay.querySelector('.tmf-modal-addcat').addEventListener('click', function(){ addCategoryRow('', '', ''); });
        overlay.querySelector('.tmf-modal-resetcat').addEventListener('click', function(event){
            clearItemCategoryCache();
            let btn = event.target;
            btn.textContent = 'Cleared';
            setTimeout(function(){ btn.textContent = 'Reset learned categories'; }, 1500);
        });
        overlay.querySelector('.tmf-modal-clearexcl').addEventListener('click', function(event){
            excluded.clear();
            saveExcluded();
            document.querySelectorAll('.tmf-fav').forEach(function(el){
                renderFavIcon(el, getItemState(parseInt(el.dataset.tmfItemId, 10)));
            });
            let btn = event.target;
            btn.textContent = 'Cleared';
            setTimeout(function(){ btn.textContent = 'Clear exclusions'; }, 1500);
        });
        // The key is masked like a password so it cannot be read off a shared screen or a
        // screenshot. "Show" is there for the times you do need to check it.
        overlay.querySelector('.tmf-modal-key-reveal').addEventListener('click', function(event){
            const keyInput = overlay.querySelector('.tmf-modal-apikey');
            const hidden = keyInput.type === 'password';
            keyInput.type = hidden ? 'text' : 'password';
            event.target.textContent = hidden ? 'Hide' : 'Show';
            event.target.title = hidden ? 'Hide the key' : 'Show the key';
        });
        overlay.querySelector('.tmf-modal-save').addEventListener('click', saveSettingsModal);

        const deltaField = overlay.querySelector('.tmf-modal-delta');
        const qtyField = overlay.querySelector('.tmf-modal-qty');
        // Live feedback: say right away whether the formula parses, instead of at Save.
        function refreshLive(){
            const live = overlay.querySelector('.tmf-modal-live');
            const problem = settingProblem(deltaField.value);
            live.classList.toggle('tmf-bad', problem != null);
            live.classList.toggle('tmf-ok', problem == null);
            live.textContent = problem != null ? problem : describeSetting(deltaField.value);
            deltaField.classList.toggle('tmf-modal-invalid', problem != null);
        }
        deltaField.addEventListener('input', refreshLive);
        overlay.addEventListener('click', function(event){
            const tab = event.target.closest ? event.target.closest('.tmf-tab') : null;
            if (tab != null){
                switchSettingsProfile(overlay, tab.dataset.profile);
                return;
            }
            const chip = event.target.closest ? event.target.closest('.tmf-chip') : null;
            if (chip == null){
                return;
            }
            if (chip.dataset.formula != null){
                deltaField.value = chip.dataset.formula;
                refreshLive();
            } else if (chip.dataset.qty != null){
                qtyField.value = chip.dataset.qty;
            }
        });
        overlay.refreshLive = refreshLive;
    }

    function addCategoryRow(name, formula, quantity){
        const list = document.querySelector('.tmf-modal-cats');
        if (list == null){
            return;
        }
        const row = document.createElement('div');
        row.className = 'tmf-modal-cat-row';
        row.innerHTML =
            '<input type="text" class="tmf-modal-cat-name" list="tmf-modal-cat-list" placeholder="Category">' +
            '<input type="text" class="tmf-modal-cat-formula" placeholder="-5%">' +
            '<input type="text" class="tmf-modal-cat-qty" placeholder="max-1">' +
            '<span class="tmf-modal-cat-del" title="Remove">' + svgIcon('x') + '</span>';
        row.querySelector('.tmf-modal-cat-name').value = name;
        row.querySelector('.tmf-modal-cat-formula').value = formula;
        row.querySelector('.tmf-modal-cat-qty').value = quantity;
        row.querySelector('.tmf-modal-cat-del').addEventListener('click', function(){ row.remove(); });
        list.appendChild(row);
    }

    // ---- Per-page settings profiles -----------------------------------------------------------
    // "market" and "bazaar" each have a price formula, a default quantity and per-category rules.
    // The current page's profile lives in the runtime variables; the other one is read from storage.
    const PAGE_PROFILE = isBazaarPage ? 'bazaar' : 'market';
    const PROFILE_DEFAULT_DELTA = { market: '-1[0]', bazaar: '-5[bazaar]' };
    const BAZAAR_PRESETS = [
        { label: 'Cheapest bazaar -$5', formula: '-5[bazaar]', hint: 'Cheapest bazaar listing minus $5 (default)' },
        { label: 'Cheapest bazaar -$1', formula: '-1[bazaar]', hint: 'Cheapest bazaar listing minus $1' },
        { label: 'Match median', formula: '[bazaar:median]', hint: 'Median bazaar listing, no discount' },
        { label: '5% above avg price', formula: '+5%[avg]', hint: 'Average sale price from the item market, plus 5%' }
    ];

    function readStoredMap(key){
        try {
            let parsed = JSON.parse(localStorage.getItem(key) ?? "{}");
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        } catch (error) {
            return {};
        }
    }

    function loadProfile(name){
        let delta = name === 'market' ? priceDeltaRaw : bazaarDeltaRaw;
        if (name === PAGE_PROFILE){
            return { delta: delta, qty: quantityModeRaw, round: roundingStep, roundDir: roundingDir, catDeltas: name === 'market' ? categoryDeltas : {}, catQty: categoryQuantities };
        }
        if (name === 'market'){
            return { delta: delta, qty: localStorage.getItem(QUANTITY_KEY_MARKET) ?? 'max', round: readRounding(ROUNDING_KEY_MARKET), roundDir: readRoundingDir(ROUNDING_DIR_KEY_MARKET),
                     catDeltas: readStoredMap(categoryDeltasKey), catQty: readStoredMap(CATEGORY_QUANTITIES_KEY_MARKET) };
        }
        return { delta: delta, qty: localStorage.getItem(QUANTITY_KEY_BAZAAR) ?? localStorage.getItem(QUANTITY_KEY_MARKET) ?? 'max',
                 round: readRounding(ROUNDING_KEY_BAZAAR), roundDir: readRoundingDir(ROUNDING_DIR_KEY_BAZAAR), catDeltas: {}, catQty: readStoredMap(CATEGORY_QUANTITIES_KEY_BAZAAR) };
    }

    // The editable shape: one row per category named by either map.
    function profileToDraft(profile){
        let names = [...new Set(Object.keys(profile.catDeltas).concat(Object.keys(profile.catQty)))];
        return {
            delta: profile.delta,
            qty: profile.qty,
            round: profile.round,
            roundDir: profile.roundDir,
            rows: names.map(function(name){ return { name: name, formula: profile.catDeltas[name] ?? '', qty: profile.catQty[name] ?? '' }; })
        };
    }

    function saveProfileDraft(name, draft){
        let delta = draft.delta.trim() === '' ? PROFILE_DEFAULT_DELTA[name] : draft.delta.trim();
        let qty = draft.qty.trim() === '' ? 'max' : draft.qty.trim();
        let round = ROUNDING_STEPS.indexOf(Number(draft.round)) !== -1 ? Number(draft.round) : 0;
        localStorage.setItem(name === 'market' ? ROUNDING_KEY_MARKET : ROUNDING_KEY_BAZAAR, String(round));
        let roundDir = ROUNDING_DIRS.indexOf(draft.roundDir) !== -1 ? draft.roundDir : 'nearest';
        localStorage.setItem(name === 'market' ? ROUNDING_DIR_KEY_MARKET : ROUNDING_DIR_KEY_BAZAAR, roundDir);
        if (name === PAGE_PROFILE){
            roundingStep = round;
            roundingDir = roundDir;
        }
        let catDeltas = {};
        let catQty = {};
        draft.rows.forEach(function(row){
            let key = row.name.trim().toLowerCase();
            if (key === ''){
                return;
            }
            if (row.formula.trim() !== ''){
                catDeltas[key] = row.formula.trim();
            }
            if (row.qty.trim() !== ''){
                catQty[key] = row.qty.trim();
            }
        });
        // Written out explicitly, even when blank, so a default can never resurface from a legacy key.
        if (name === 'market'){
            priceDeltaRaw = delta;
            localStorage.setItem("freaky-market-helper-price-delta", delta);
            localStorage.setItem(QUANTITY_KEY_MARKET, qty);
            localStorage.setItem(categoryDeltasKey, JSON.stringify(catDeltas));
            localStorage.setItem(CATEGORY_QUANTITIES_KEY_MARKET, JSON.stringify(catQty));
        } else {
            bazaarDeltaRaw = delta;
            localStorage.setItem("freaky-market-helper-bazaar-delta", delta);
            localStorage.setItem(QUANTITY_KEY_BAZAAR, qty);
            localStorage.setItem(CATEGORY_QUANTITIES_KEY_BAZAAR, JSON.stringify(catQty));
        }
        if (name === PAGE_PROFILE){
            quantityModeRaw = qty;
            categoryQuantities = catQty;
            if (name === 'market'){
                categoryDeltas = catDeltas;
            }
        }
    }

    function collectSettingsDraft(overlay){
        return {
            delta: overlay.querySelector('.tmf-modal-delta').value,
            qty: overlay.querySelector('.tmf-modal-qty').value,
            round: Number(overlay.querySelector('.tmf-modal-round').value),
            roundDir: overlay.querySelector('.tmf-modal-round-dir').value,
            rows: Array.from(overlay.querySelectorAll('.tmf-modal-cat-row')).map(function(row){
                return {
                    name: row.querySelector('.tmf-modal-cat-name').value,
                    formula: row.querySelector('.tmf-modal-cat-formula').value,
                    qty: row.querySelector('.tmf-modal-cat-qty').value
                };
            })
        };
    }

    // Show one profile's draft in the form: its own presets, placeholder and category columns.
    function renderSettingsProfile(overlay, name){
        overlay.activeProfile = name;
        let draft = overlay.drafts[name];
        let isBazaar = name === 'bazaar';
        overlay.querySelectorAll('.tmf-tab').forEach(function(tab){
            tab.classList.toggle('tmf-tab--on', tab.dataset.profile === name);
        });
        overlay.querySelector('.tmf-modal').classList.toggle('tmf-modal--bazaar', isBazaar);
        overlay.querySelector('.tmf-modal-profile-sub').textContent = isBazaar
            ? 'Bazaar Add Items and click-to-fill. Bazaar sales carry no tax.'
            : 'Item Market Add Items. Item market sales pay a 5% tax.';
        overlay.querySelector('.tmf-price-chips').innerHTML = (isBazaar ? BAZAAR_PRESETS : PRICE_PRESETS).map(function(preset){
            return '<span class="tmf-chip" data-formula="' + escapeHtml(preset.formula) + '" title="' + escapeHtml(preset.hint) + '">' + escapeHtml(preset.label) + '</span>';
        }).join('');
        overlay.querySelector('.tmf-modal-delta').placeholder = PROFILE_DEFAULT_DELTA[name];
        overlay.querySelector('.tmf-modal-delta').value = draft.delta;
        overlay.querySelector('.tmf-modal-qty').value = draft.qty;
        overlay.querySelector('.tmf-modal-round').value = String(draft.round ?? 0);
        overlay.querySelector('.tmf-modal-round-dir').value = draft.roundDir ?? 'nearest';
        const list = overlay.querySelector('.tmf-modal-cats');
        list.innerHTML = '';
        draft.rows.forEach(function(row){ addCategoryRow(row.name, row.formula, row.qty); });
        clearSettingsError(overlay);
        if (overlay.refreshLive) { overlay.refreshLive(); }
    }

    function switchSettingsProfile(overlay, name){
        if (name == null || name === overlay.activeProfile){
            return;
        }
        overlay.drafts[overlay.activeProfile] = collectSettingsDraft(overlay);
        renderSettingsProfile(overlay, name);
    }

    function openSettingsModal(){
        ensureSettingsModal();
        const overlay = document.querySelector('.tmf-settings-overlay');
        overlay.drafts = { market: profileToDraft(loadProfile('market')), bazaar: profileToDraft(loadProfile('bazaar')) };
        renderSettingsProfile(overlay, PAGE_PROFILE);
        const keyInput = overlay.querySelector('.tmf-modal-apikey');
        keyInput.value = (apiKey != null && apiKey.indexOf('PDA-APIKEY') === -1) ? apiKey : '';
        // Remembered so Save can tell "the user emptied the field" (remove the key) from "there
        // was never anything to show" (e.g. a PDA-supplied key, which must be left alone).
        keyInput.dataset.initialKey = keyInput.value;
        // However the key was left last time, it is masked again on every open.
        keyInput.type = 'password';
        const keyReveal = overlay.querySelector('.tmf-modal-key-reveal');
        keyReveal.textContent = 'Show';
        keyReveal.title = 'Show the key';
        overlay.classList.add('tmf-modal-overlay--open');
    }

    function closeSettingsModal(){
        const overlay = document.querySelector('.tmf-settings-overlay');
        if (overlay != null){
            overlay.classList.remove('tmf-modal-overlay--open');
        }
    }

    // ---- Settings validation ----------------------------------------------------------
    // Save refuses anything the filler could not act on later. A bad formula used to be stored
    // happily and then fail every row that reached it, with nothing on screen to say why.

    // A price formula is an optional discount ("-1", "+5", "-5%") followed by an optional
    // source in brackets. Either half may be left out; a bare source means "as it stands".
    function formulaProblem(branch){
        let open = branch.indexOf('[');
        let delta = (open === -1 ? branch : branch.substring(0, open)).trim();
        if (delta !== '' && !/^[-+]?\d+(\.\d+)?%?$/.test(delta)){
            return "'" + delta + "' is not a discount. Use -1, +5, -5%, or nothing at all.";
        }
        if (open === -1){
            return null;
        }
        let close = branch.indexOf(']', open);
        if (close === -1){
            return "'" + branch + "' is missing its closing ].";
        }
        if (branch.substring(close + 1).trim() !== ''){
            return "'" + branch + "' has stray text after the ].";
        }
        let token = bracketToken(branch);
        if (token === 'market' || token === 'avg' || token === 'average' || token === 'median' || /^\d+$/.test(token)){
            return null;
        }
        if (token === 'bazaar' || token.indexOf('bazaar:') === 0){
            let argument = token.substring('bazaar'.length).replace(/^:/, '').trim();
            if (argument === '' || argument === 'avg' || argument === 'average' || argument === 'median' || /^\d+$/.test(argument)){
                return null;
            }
            return "[" + token + "] is not a bazaar source. Use [bazaar], [bazaar:2], [bazaar:avg] or [bazaar:median].";
        }
        return "[" + token + "] is not a price source. Use [0], [median], [avg], [market] or [bazaar].";
    }

    // Whole setting: a lone formula, "a | b", or min(...)/max(...) around a list of them, which
    // may themselves hold further calls. Blank is always fine, since it means "use the default".
    function settingProblem(setting){
        let raw = String(setting ?? '').trim();
        if (raw === ''){
            return null;
        }
        // Checked once up front so the term walk below can trust every ( to have its ).
        let depth = 0;
        for (let i = 0; i < raw.length; i++){
            if (raw.charAt(i) === '('){
                depth++;
            } else if (raw.charAt(i) === ')'){
                depth--;
                if (depth < 0){
                    return "there is a ) with no ( to open it.";
                }
            }
        }
        if (depth > 0){
            return "min() and max() need a closing ).";
        }
        return expressionProblem(raw);
    }

    // One level of a setting: the terms between its separators, each a call or a formula.
    function expressionProblem(body){
        let terms = splitTopLevel(body);
        for (let i = 0; i < terms.length; i++){
            let term = terms[i].trim();
            if (term === ''){
                return "there is an empty formula next to a separator.";
            }
            let open = term.indexOf('(');
            if (open === -1){
                let problem = formulaProblem(term);
                if (problem != null){
                    return problem;
                }
                continue;
            }
            let name = term.substring(0, open).trim().toLowerCase();
            if (name !== 'min' && name !== 'max'){
                return name === ''
                    ? "a formula cannot start with (. Only min(...) and max(...) use brackets."
                    : "'" + term.substring(0, open).trim() + "' is not a function. Only min(...) and max(...) use brackets.";
            }
            let close = matchingParen(term, open);
            if (term.substring(close + 1).trim() !== ''){
                return "'" + term + "' has stray text after the ). Separate formulas with | or ,.";
            }
            let inner = term.substring(open + 1, close);
            if (inner.trim() === ''){
                return "min() and max() need at least one formula between the brackets.";
            }
            let problem = expressionProblem(inner);
            if (problem != null){
                return problem;
            }
        }
        return null;
    }

    function reportSettingsError(overlay, input, message){
        let box = document.createElement('div');
        box.className = 'tmf-modal-error';
        box.textContent = message;
        (input.closest('.tmf-modal-cat-row, .tmf-modal-key') ?? input).after(box);
        input.classList.add('tmf-modal-invalid');
        input.focus();
        box.scrollIntoView({ block: 'center' });
        return false;
    }

    function clearSettingsError(overlay){
        if (overlay == null){
            return;
        }
        overlay.querySelector('.tmf-modal-error')?.remove();
        overlay.querySelectorAll('.tmf-modal-invalid').forEach(function(input){
            input.classList.remove('tmf-modal-invalid');
        });
    }

    // The first problem in one profile's draft, as {message, field} — field says which input to mark.
    function draftProblem(draft, label){
        let deltaProblem = settingProblem(draft.delta);
        if (deltaProblem != null){
            return { message: label + ' price: ' + deltaProblem, field: { kind: 'delta' } };
        }
        if (draft.qty.trim() !== '' && !isKnownQuantityMode(draft.qty)){
            return { message: label + ' quantity: use max, max-1, a plain number, or skip.', field: { kind: 'qty' } };
        }
        for (let i = 0; i < draft.rows.length; i++){
            let row = draft.rows[i];
            let name = row.name.trim();
            if (name === ''){
                // An entirely blank row is dropped on save; only one carrying settings is a
                // mistake worth stopping for.
                if (row.formula.trim() !== '' || row.qty.trim() !== ''){
                    return { message: label + ': this category row needs a category name.', field: { kind: 'row', index: i, part: 'name' } };
                }
                continue;
            }
            let rowProblem = settingProblem(row.formula);
            if (rowProblem != null){
                return { message: label + ' ' + name + ' price: ' + rowProblem, field: { kind: 'row', index: i, part: 'formula' } };
            }
            if (row.qty.trim() !== '' && !isKnownQuantityMode(row.qty)){
                return { message: label + ' ' + name + ' quantity: use max, max-1, a plain number, or skip.', field: { kind: 'row', index: i, part: 'qty' } };
            }
        }
        return null;
    }

    // True when every field of both profiles can be saved. Otherwise the tab with the first bad
    // field is shown, the field is marked, the reason is given, and nothing the user typed is lost.
    function validateSettingsModal(overlay){
        clearSettingsError(overlay);
        overlay.drafts[overlay.activeProfile] = collectSettingsDraft(overlay);
        let order = [overlay.activeProfile, overlay.activeProfile === 'market' ? 'bazaar' : 'market'];
        for (let i = 0; i < order.length; i++){
            let name = order[i];
            let problem = draftProblem(overlay.drafts[name], name === 'market' ? 'Item Market' : 'Bazaar');
            if (problem == null){
                continue;
            }
            if (overlay.activeProfile !== name){
                renderSettingsProfile(overlay, name);
            }
            let input;
            if (problem.field.kind === 'delta'){
                input = overlay.querySelector('.tmf-modal-delta');
            } else if (problem.field.kind === 'qty'){
                input = overlay.querySelector('.tmf-modal-qty');
            } else {
                input = overlay.querySelectorAll('.tmf-modal-cat-row')[problem.field.index].querySelector('.tmf-modal-cat-' + problem.field.part);
            }
            return reportSettingsError(overlay, input, problem.message);
        }
        let keyInput = overlay.querySelector('.tmf-modal-apikey');
        let key = keyInput.value.trim();
        if (key !== '' && key.length !== 16){
            return reportSettingsError(overlay, keyInput, 'Public API key: a Torn key is 16 characters long.');
        }
        return true;
    }

    function saveSettingsModal(){
        const overlay = document.querySelector('.tmf-settings-overlay');
        if (overlay == null){
            return;
        }
        if (!validateSettingsModal(overlay)){
            return;
        }
        saveProfileDraft('market', overlay.drafts.market);
        saveProfileDraft('bazaar', overlay.drafts.bazaar);
        const keyInput = overlay.querySelector('.tmf-modal-apikey');
        let keyVal = keyInput.value.trim();
        if (keyVal.length === 16){
            apiKey = keyVal;
            localStorage.setItem("freaky-market-helper-apikey", keyVal);
        } else if (keyVal === '' && (keyInput.dataset.initialKey ?? '') !== ''){
            // The user emptied a key that was showing: remove it. A field that was empty from
            // the start (no key, or a PDA-supplied one) is left alone.
            apiKey = null;
            localStorage.removeItem("freaky-market-helper-apikey");
        }
        closeSettingsModal();
        refreshQuickChanges();
    }

    function performOperation(number, operation) {
        // A formula that is nothing but a source — "[market]", "[bazaar]" — leaves no delta
        // behind, and means "take the source price as it stands".
        if (operation == null || operation.trim() === '') {
            return number;
        }
        const match = operation.match(/^([-+]?)(\d+(?:\.\d+)?)(%)?$/);
        if (!match) {
            throw new Error('Invalid operation string');
        }
        const [, operator, operand, isPercentage] = match;
        const operandValue = parseFloat(operand);
        const adjustedOperand = isPercentage ? (number * operandValue) / 100 : operandValue;
        switch (operator) {
            case '':
            case '+':
                return number + adjustedOperand;
            case '-':
                return number - adjustedOperand;
            default:
                throw new Error('Invalid operator');
        }
    }

    function formatNumberWithCommas(number) {
        return new Intl.NumberFormat('en-US').format(number);
    }

    function checkApiKey(checkExisting = true) {
        if (!needsTornApiKey()){
            return;
        }
        if (!checkExisting || !hasUsableApiKey()){
            // Never pre-filled: a browser prompt shows its contents in plain text, and this
            // dialog is the one that ends up on screen when the script is being demonstrated.
            let userInput = prompt("Please enter a PUBLIC Api Key. It is kept only in this browser, never shared, and only used to read item prices from Torn:", '');
            if (userInput !== null && userInput.trim().length == 16) {
                apiKey = userInput.trim();
                localStorage.setItem("freaky-market-helper-apikey", apiKey);
            } else {
                console.error("[FreakyMarketHelper] User cancelled the Api Key input.");
            }
        }
    }

    // The median unit across every listing, weighted by quantity. Walks the sorted listings
    // instead of expanding them unit by unit, which a stack of millions would never survive.
    function getMedianPrice(items) {
        const sorted = items
            .map(item => ({ price: item.price, amount: Math.max(0, Math.floor(item.amount ?? 1)) }))
            .filter(item => item.amount > 0)
            .sort((a, b) => a.price - b.price);
        const total = sorted.reduce((sum, item) => sum + item.amount, 0);
        if (total === 0) {
            return items.length > 0 ? items[0].price : undefined;
        }
        // The price of the unit at 0-based position `index` in the sorted run.
        const unitAt = index => {
            for (const item of sorted) {
                if (index < item.amount) {
                    return item.price;
                }
                index -= item.amount;
            }
        };
        const mid = Math.floor(total / 2);
        return total % 2 === 0 ? (unitAt(mid - 1) + unitAt(mid)) / 2 : unitAt(mid);
    }

    function getCurrentPage(){
        // Case-insensitive, and tolerant of the "Your Items" naming Torn uses for the
        // view-listings tab.
        let href = window.location.href.toLowerCase();
        if (isBazaarPage){
            // The bazaar's Add Items and Manage tabs.
            if (/#\/add(\/|\?|$)/.test(href)){
                return pages.AddItems;
            }
            return /#\/manage(\/|\?|$)/.test(href) ? pages.ViewItems : pages.Other;
        }
        if (href.indexOf('#/addlisting') > -1){
            return pages.AddItems;
        } else if (href.indexOf('#/viewlisting') > -1 || href.indexOf('#/youritems') > -1){
            return pages.ViewItems;
        } else {
            return pages.Other;
        }
    }

    function getCurrentMarketTax() {
        return 0.05;
    }

    const startHold = () => {
        clearTimeout(holdTimer);
        holdFired = false;
        holdTimer = setTimeout(() => {
            // The release that ends this hold will fire a click; flag it so it is swallowed.
            holdFired = true;
            openSettingsModal();
        }, 2000);
    };

    const cancelHold = () => {
        clearTimeout(holdTimer);
    };

    class StringBuilder {
        constructor() {
            this.parts = [];
        }
        append(str) {
            this.parts.push(str);
            return this;
        }
        toString() {
            return this.parts.join('');
        }
    }
})();
