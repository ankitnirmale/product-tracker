// ============================================
// Multi-Product Price Scraper
// Scrapes product name & price from Amazon or Flipkart,
// saves every data-point to a local JSON file,
// detects significant price drops, and sends
// Telegram notifications when a deal is found.
//
// Usage:
//   node scraper.js                 – scrape all products once
//   node scraper.js --watch         – scrape continuously (every 10 min)
//   node scraper.js <product-url>   – scrape a single URL (quick mode)
// ============================================

require("dotenv").config(); // Load .env variables
const axios = require("axios");
const cheerio = require("cheerio");
const fs = require("fs");
const path = require("path");

// ── Telegram Config ──────────────────────────────────────
// Set these in a .env file (see .env.example)
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";

// File paths (same folder as this script)
const HISTORY_FILE  = path.join(__dirname, "price_history.json");
const PRODUCTS_FILE = path.join(__dirname, "products.json");

// A price drop above this threshold (0 – 1) is flagged as a deal
const SIGNIFICANT_DROP_THRESHOLD = 0.30; // 30%

// Retry & timeout configuration
const MAX_RETRIES     = 3;      // total attempts per product
const REQUEST_TIMEOUT  = 15000; // 15 seconds per request
const BASE_DELAY_MS    = 2000;  // starting back-off delay (doubles each retry)

// Continuous-mode polling interval (default: 10 minutes)
const POLL_INTERVAL_MS = 10 * 60 * 1000;

// ── Helpers ──────────────────────────────────────────────

/** Simple promise-based sleep. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Detect which site a URL belongs to.
 * Returns "amazon", "flipkart", or null.
 */
function detectSite(url) {
  if (url.includes("amazon")) return "amazon";
  if (url.includes("flipkart")) return "flipkart";
  return null;
}

/**
 * Return a concise, human-readable description for a request error.
 * @param {Error} error
 * @returns {string}
 */
function formatError(error) {
  if (error.response) {
    const { status, statusText } = error.response;
    return `HTTP ${status} (${statusText || "error"})`;
  }
  switch (error.code) {
    case "ECONNABORTED": return "Request timed out";
    case "ENOTFOUND":    return "DNS lookup failed – site unreachable";
    case "ECONNREFUSED": return "Connection refused by server";
    case "ECONNRESET":   return "Connection reset by server";
    case "ERR_BAD_REQUEST": return "Bad request (malformed URL?)";
    default: return error.message || "Unknown error";
  }
}

// ── Scraping ─────────────────────────────────────────────

/**
 * Fetch the raw HTML of a product page with automatic retries.
 * On failure the request is retried up to MAX_RETRIES times with
 * exponential back-off (2 s → 4 s → 8 s …).
 *
 * @param {string} url – full product URL
 * @returns {Promise<string>} raw HTML
 * @throws after all retries are exhausted
 */
async function fetchWithRetry(url) {
  let lastError;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const { data: html } = await axios.get(url, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
            "AppleWebKit/537.36 (KHTML, like Gecko) " +
            "Chrome/120.0.0.0 Safari/537.36",
          "Accept-Language": "en-US,en;q=0.9",
        },
        timeout: REQUEST_TIMEOUT,
      });
      return html; // success – no need to retry
    } catch (err) {
      lastError = err;

      // Don't retry on client errors (4xx) – they won't change
      if (err.response && err.response.status >= 400 && err.response.status < 500) {
        console.error(`   ⚠️  Attempt ${attempt}/${MAX_RETRIES} – ${formatError(err)} (not retrying)`);
        break;
      }

      if (attempt < MAX_RETRIES) {
        const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1);
        console.warn(`   ⚠️  Attempt ${attempt}/${MAX_RETRIES} failed – ${formatError(err)}`);
        console.warn(`       Retrying in ${(delay / 1000).toFixed(0)}s...`);
        await sleep(delay);
      } else {
        console.error(`   ⚠️  Attempt ${attempt}/${MAX_RETRIES} failed – ${formatError(err)}`);
      }
    }
  }

  // All retries exhausted
  throw lastError;
}

/**
 * Extract product details using site-specific CSS selectors.
 * @param {string} html  – raw HTML of the product page
 * @param {string} site  – "amazon" or "flipkart"
 * @returns {{ name: string, price: string }}
 */
function extractProduct(html, site) {
  const $ = cheerio.load(html);

  let name = "";
  let price = "";

  if (site === "amazon") {
    // Amazon product title lives in #productTitle
    name = $("#productTitle").text().trim();

    // Amazon shows the "whole" price inside .a-price .a-offscreen
    // or falls back to #priceblock_ourprice / #priceblock_dealprice
    price =
      $(".a-price .a-offscreen").first().text().trim() ||
      $("#priceblock_ourprice").text().trim() ||
      $("#priceblock_dealprice").text().trim() ||
      $(".a-price-whole").first().text().trim();
  }

  if (site === "flipkart") {
    // Flipkart product title
    name =
      $(".VU-ZEz").first().text().trim() ||
      $("h1.yhB1nd span").first().text().trim() ||
      $("span.VU-ZEz").first().text().trim();

    // Flipkart price
    price =
      $(".Nx9bqj.CxhGGd").first().text().trim() ||
      $("div.Nx9bqj").first().text().trim() ||
      $("div._30jeq3").first().text().trim();
  }

  return { name, price };
}

// ── Storage ──────────────────────────────────────────────

/**
 * Load the product list from products.json.
 * Each entry should have { label, url }.
 * Returns an empty array if the file is missing or invalid.
 */
function loadProducts() {
  try {
    if (!fs.existsSync(PRODUCTS_FILE)) {
      return [];
    }

    const raw = fs.readFileSync(PRODUCTS_FILE, "utf-8");
    if (!raw.trim()) return [];

    const data = JSON.parse(raw);
    if (!Array.isArray(data)) {
      console.warn("⚠️  products.json did not contain an array.");
      return [];
    }

    // Basic validation – keep only entries with a url
    return data.filter((p) => p && typeof p.url === "string");
  } catch (err) {
    if (err instanceof SyntaxError) {
      console.error("❌  products.json contains invalid JSON.");
    } else {
      console.error("❌  Error reading products.json:", err.message);
    }
    return [];
  }
}

/**
 * Load existing price history from the JSON file.
 * Returns an empty array if the file doesn't exist or is corrupt.
 */
function loadHistory() {
  try {
    if (!fs.existsSync(HISTORY_FILE)) {
      return [];
    }

    const raw = fs.readFileSync(HISTORY_FILE, "utf-8");

    // Handle empty file gracefully
    if (!raw.trim()) {
      return [];
    }

    const data = JSON.parse(raw);

    // Make sure the parsed value is actually an array
    if (!Array.isArray(data)) {
      console.warn("⚠️  History file did not contain an array – starting fresh.");
      return [];
    }

    return data;
  } catch (err) {
    if (err instanceof SyntaxError) {
      console.warn("⚠️  History file contains invalid JSON – starting fresh.");
    } else {
      console.error("❌  Error reading history file:", err.message);
    }
    return [];
  }
}

/**
 * Save a product data-point (name, price, timestamp) to the
 * history file.  Appends to existing data instead of overwriting.
 * @param {{ name: string, price: string }} product
 */
function saveProduct(product) {
  const entry = {
    name: product.name || "N/A",
    price: product.price || "N/A",
    timestamp: new Date().toISOString(),
  };

  try {
    // Load existing history, append the new entry, then write back
    const history = loadHistory();
    history.push(entry);
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(history, null, 2), "utf-8");
    console.log(`   💾  Saved to ${path.basename(HISTORY_FILE)}  (${history.length} total entries)`);
  } catch (err) {
    console.error("   ❌  Error saving history:", err.message);
  }
}

// ── Price Comparison ─────────────────────────────────────

/**
 * Parse a price string like "₹1,299.00" or "$49.99" into a number.
 * Strips everything except digits and the decimal point.
 * Returns NaN if the string contains no numeric value.
 * @param {string} priceStr
 * @returns {number}
 */
function parsePrice(priceStr) {
  if (!priceStr || priceStr === "N/A") return NaN;
  // Remove currency symbols, commas, spaces, etc.
  const cleaned = priceStr.replace(/[^\d.]/g, "");
  return cleaned ? parseFloat(cleaned) : NaN;
}

/**
 * Find the most recent history entry for the same product name.
 * @param {string} productName
 * @param {Array}  history – full price-history array
 * @returns {{ name: string, price: string, timestamp: string } | null}
 */
function getLastPrice(productName, history) {
  // Walk backward to find the latest entry with a matching name
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].name === productName) {
      return history[i];
    }
  }
  return null;
}

/**
 * Compare the current price against the previous price for the
 * same product.  Prints an alert when the price drops, and a
 * special "significant deal" alert when the drop exceeds the
 * configured threshold.
 *
 * @param {{ name: string, price: string }} product – current scrape
 * @param {Array} history – history loaded *before* the new entry was saved
 * @returns {{ dropPercent: number, isSignificant: boolean } | null}
 */
function comparePrices(product, history) {
  const previous = getLastPrice(product.name, history);
  if (!previous) {
    console.log("\nℹ️  No previous price on record – nothing to compare.");
    return null;
  }

  const oldPrice = parsePrice(previous.price);
  const newPrice = parsePrice(product.price);

  if (isNaN(oldPrice) || isNaN(newPrice)) {
    console.log("\n⚠️  Could not parse prices for comparison.");
    return null;
  }

  if (newPrice === oldPrice) {
    console.log("\n📊  Price is unchanged since the last check.");
    return { dropPercent: 0, isSignificant: false };
  }

  const change = oldPrice - newPrice;          // positive = price dropped
  const changePercent = change / oldPrice;     // fraction (0 – 1 range)
  const pctDisplay = Math.abs(changePercent * 100).toFixed(1);

  if (change > 0) {
    // Price went down
    const isSignificant = changePercent >= SIGNIFICANT_DROP_THRESHOLD;

    console.log("\n📉  Price DROP detected!");
    console.log(`   Previous : ${previous.price}  (${previous.timestamp})`);
    console.log(`   Current  : ${product.price}`);
    console.log(`   Change   : -${pctDisplay}%`);

    if (isSignificant) {
      console.log("\n" + "🔥".repeat(3));
      console.log("🔥  🚨  SIGNIFICANT DEAL ALERT!  🚨  🔥");
      console.log(`🔥  Price dropped by ${pctDisplay}% (over ${SIGNIFICANT_DROP_THRESHOLD * 100}% threshold)`);
      console.log("🔥" .repeat(3));
    }

    return { dropPercent: changePercent * 100, isSignificant };
  } else {
    // Price went up
    console.log("\n📈  Price went UP since last check.");
    console.log(`   Previous : ${previous.price}  (${previous.timestamp})`);
    console.log(`   Current  : ${product.price}`);
    console.log(`   Change   : +${pctDisplay}%`);
    return { dropPercent: changePercent * 100, isSignificant: false };
  }
}

// ── Telegram Notifications ───────────────────────────────

/**
 * Check whether Telegram credentials are configured.
 * @returns {boolean}
 */
function isTelegramConfigured() {
  return Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID);
}

/**
 * Send a Telegram message via the Bot API.
 * Silently skips if credentials are not set.
 *
 * @param {{ name: string, price: string }} product  – current scrape
 * @param {{ price: string, timestamp: string }} previous – last recorded entry
 * @param {string} dropPercent – formatted percentage string (e.g. "42.5")
 */
async function sendTelegramAlert(product, previous, dropPercent) {
  if (!isTelegramConfigured()) {
    console.log("\nℹ️  Telegram not configured – skipping notification.");
    console.log("   Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in your .env file.");
    return;
  }

  // Build a nicely formatted message (Telegram MarkdownV2)
  // We use plain text here to avoid escaping headaches.
  const text = [
    "🚨  PRICE DROP ALERT  🚨",
    "",
    `📦  Product : ${product.name}`,
    `💰  Old Price : ${previous.price}`,
    `💰  New Price : ${product.price}`,
    `📉  Drop : ${dropPercent}%`,
    "",
    `🕒  Detected at : ${new Date().toLocaleString()}`,
    "",
    "🔥  This is a SIGNIFICANT DEAL!",
  ].join("\n");

  const apiUrl = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;

  try {
    await axios.post(
      apiUrl,
      {
        chat_id: TELEGRAM_CHAT_ID,
        text,
        disable_web_page_preview: true,
      },
      { timeout: 10000 }
    );
    console.log("\n✅  Telegram notification sent!");
  } catch (err) {
    // Surface useful details without crashing the scraper
    if (err.response) {
      const { status, data } = err.response;
      console.error(`\n❌  Telegram API error (${status}):`, data?.description || data);
    } else if (err.code === "ENOTFOUND" || err.code === "ECONNREFUSED") {
      console.error("\n❌  Could not reach Telegram API. Check your internet connection.");
    } else if (err.code === "ECONNABORTED") {
      console.error("\n❌  Telegram API request timed out.");
    } else {
      console.error("\n❌  Failed to send Telegram notification:", err.message);
    }
  }
}

// ── Per-Product Pipeline ─────────────────────────────────

/**
 * Full scrape → compare → notify → save pipeline for one product.
 * Errors are caught and logged so that one failure doesn't stop
 * the remaining products in the queue.
 *
 * @param {string} url   – product page URL
 * @param {string} label – friendly label (used only for logging)
 * @returns {Promise<boolean>} true if the product was processed successfully
 */
async function processProduct(url, label) {
  // 1. Validate the URL
  try {
    new URL(url);
  } catch {
    console.error(`   ❌  Invalid URL: ${url}`);
    return false;
  }

  // 2. Detect the site
  const site = detectSite(url);
  if (!site) {
    console.error("   ❌  Only Amazon and Flipkart URLs are supported.");
    return false;
  }

  try {
    // 3. Fetch & extract (with retry logic)
    const html = await fetchWithRetry(url);
    const product = extractProduct(html, site);

    if (!product.name && !product.price) {
      console.log("   ⚠️  Could not find product details.");
      console.log("      The page structure may have changed, or the URL is not a product page.");
      return false;
    }

    // 4. Display
    console.log(`   📦  Name  : ${product.name || "N/A"}`);
    console.log(`   💰  Price : ${product.price || "N/A"}`);

    // 5. Compare with previous price (before saving)
    const history = loadHistory();
    const comparison = comparePrices(product, history);

    // 6. Telegram alert on significant deal
    if (comparison && comparison.isSignificant) {
      const previous = getLastPrice(product.name, history);
      await sendTelegramAlert(product, previous, comparison.dropPercent.toFixed(1));
    }

    // 7. Save to price history
    saveProduct(product);
    return true;
  } catch (error) {
    console.error(`   ❌  Failed after ${MAX_RETRIES} attempt(s): ${formatError(error)}`);
    return false;
  }
}

// ── Batch Cycle ──────────────────────────────────────────

/**
 * Run one full scrape cycle across all products in products.json.
 * Re-reads the product list each time so you can edit the file
 * without restarting the process.
 *
 * @param {number} cycleNum – cycle counter (for logging)
 * @returns {Promise<{ success: number, failed: number, total: number }>}
 */
async function runCycle(cycleNum) {
  const timestamp = new Date().toLocaleString();
  console.log("\n" + "═".repeat(50));
  console.log(`🔄  Cycle #${cycleNum}  –  ${timestamp}`);
  console.log("═".repeat(50));

  // Re-read products each cycle (allows live edits)
  const products = loadProducts();

  if (products.length === 0) {
    console.log("⚠️  No products found in products.json – skipping cycle.");
    return { success: 0, failed: 0, total: 0 };
  }

  console.log(`🛒  Scraping ${products.length} product(s)...\n`);

  let success = 0;
  let failed = 0;

  for (let i = 0; i < products.length; i++) {
    const { label, url } = products[i];
    const displayName = label || url;

    console.log("─".repeat(50));
    console.log(`[${i + 1}/${products.length}]  🏷️   ${displayName}`);
    console.log("─".repeat(50));

    try {
      const ok = await processProduct(url, displayName);
      if (ok) {
        success++;
      } else {
        failed++;
      }
    } catch (err) {
      console.error(`   ❌  Unexpected failure: ${err.message}`);
      failed++;
    }

    // Brief pause between requests to be polite to servers
    if (i < products.length - 1) {
      await sleep(2000);
    }
  }

  // ── Cycle summary ──
  const mem = process.memoryUsage();
  const memMB = (mem.heapUsed / 1024 / 1024).toFixed(1);

  console.log("\n" + "═".repeat(50));
  console.log(`📊  Cycle #${cycleNum} complete  –  ${success} ok, ${failed} failed / ${products.length} total`);
  console.log(`💾  Memory: ${memMB} MB heap used`);

  return { success, failed, total: products.length };
}

// ── Watch Mode ───────────────────────────────────────────

/**
 * Start continuous monitoring.  Runs an initial cycle immediately,
 * then repeats at POLL_INTERVAL_MS using setInterval.
 */
async function startWatchMode() {
  const intervalMin = (POLL_INTERVAL_MS / 60000).toFixed(0);

  console.log("\n" + "▓".repeat(50));
  console.log("👁️   WATCH MODE – continuous price monitoring");
  console.log(`⏱️   Interval: every ${intervalMin} minutes`);
  console.log("🛑  Press Ctrl+C to stop");
  console.log("▓".repeat(50));

  let cycleNum = 0;
  let running = false; // guard against overlapping cycles

  /** Run one guarded cycle. */
  async function tick() {
    if (running) {
      console.log("\n⏳  Previous cycle still running – skipping.");
      return;
    }
    running = true;
    try {
      cycleNum++;
      await runCycle(cycleNum);

      const nextRun = new Date(Date.now() + POLL_INTERVAL_MS).toLocaleTimeString();
      console.log(`\n⏰  Next cycle at ${nextRun}`);
    } catch (err) {
      console.error("❌  Cycle crashed:", err.message);
    } finally {
      running = false;
    }
  }

  // Run immediately, then schedule
  await tick();
  const intervalId = setInterval(tick, POLL_INTERVAL_MS);

  // ── Graceful shutdown ──────────────────────────────────
  function shutdown(signal) {
    console.log(`\n\n🛑  Received ${signal} – shutting down gracefully...`);
    clearInterval(intervalId);
    console.log("👋  Goodbye!");
    process.exit(0);
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

// ── Main ─────────────────────────────────────────────────

async function main() {
  const arg = process.argv[2];

  // ── Mode 1: Single URL (quick mode) ──
  if (arg && arg !== "--watch") {
    console.log("\n🔍  Quick mode – scraping a single URL...\n");
    console.log("─".repeat(50));
    console.log(`🏷️   ${arg}`);
    console.log("─".repeat(50));
    const ok = await processProduct(arg, arg);
    console.log("\n" + "═".repeat(50));
    console.log(ok ? "✅  Done." : "❌  Failed.");
    process.exitCode = ok ? 0 : 1;
    return;
  }

  // ── Mode 2: Continuous watch mode (--watch) ──
  if (arg === "--watch") {
    await startWatchMode();
    return; // keeps running via setInterval
  }

  // ── Mode 3: One-shot batch (default) ──
  const result = await runCycle(1);

  if (result.total === 0) {
    console.error("\n❌  No products to scrape.");
    console.error("   Add products to products.json or pass a URL:");
    console.error("   node scraper.js <product-url>");
    process.exit(1);
  }
}

// Run the scraper
main();
