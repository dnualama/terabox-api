const { chromium } = require("playwright");

const shareUrl = process.env.SHARE_URL;
if (!shareUrl) {
  console.error("Missing repository secret TERABOX_TEST_SHARE_URL.");
  process.exit(2);
}
if (!/^https?:\/\/(www\.)?(1024)?terabox\.com\/s\//i.test(shareUrl)) {
  console.error("The configured secret is not a recognized TeraBox share URL.");
  process.exit(2);
}

// Ask GitHub Actions to mask the full URL if it appears in an unexpected error.
console.log(`::add-mask::${shareUrl}`);

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

async function readSmall(response, limit = 2048) {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let size = 0;
  while (size < limit) {
    const { value, done } = await reader.read();
    if (done) break;
    const part = value.subarray(0, limit - size);
    chunks.push(part);
    size += part.length;
    if (part.length < value.length) break;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks.map((x) => Buffer.from(x)));
}

async function main() {
  let streamUrl = null;
  let browserTitle = "";
  let finalHost = "";

  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-blink-features=AutomationControlled"],
  });

  try {
    const context = await browser.newContext({ userAgent: UA });
    const page = await context.newPage();

    page.on("request", (request) => {
      const url = request.url();
      if (!streamUrl && url.includes("/share/streaming") && url.includes("M3U8_SUBTITLE_SRT")) {
        streamUrl = url.replace("M3U8_SUBTITLE_SRT", "M3U8_FLV_264_480");
      }
    });

    try {
      await page.goto(shareUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(35000);
      browserTitle = await page.title().catch(() => "");
      finalHost = new URL(page.url()).host;
    } catch (_error) {
      console.log(
        "Browser navigation: failed or timed out (details suppressed to protect the share link).",
      );
      try {
        finalHost = new URL(page.url()).host;
      } catch {
        // The final URL may be unavailable after a navigation failure.
      }
    }

    console.log("Browser capture: " + (streamUrl ? "FOUND /share/streaming request" : "NOT FOUND"));
    console.log("Browser final host: " + (finalHost || "unavailable"));
    console.log("Page title available: " + Boolean(browserTitle));
  } finally {
    await browser.close();
  }

  if (!streamUrl) {
    console.log("RESULT: No HLS request was captured during the browser page load.");
    process.exit(0);
  }

  const headers = {
    "User-Agent": UA,
    Referer: shareUrl,
    Origin: "https://www.terabox.com",
    Accept: "*/*",
  };

  let playlistUrl = streamUrl;
  let playlistResponse;
  let playlistText = "";

  try {
    playlistResponse = await fetch(playlistUrl, { headers, redirect: "follow" });
    playlistText = await playlistResponse.text();
  } catch (_error) {
    console.log("Cookie-free manifest request: NETWORK ERROR (details suppressed).");
    console.log(
      "RESULT: Browser captured a stream request, but Node could not fetch its manifest.",
    );
    process.exit(0);
  }

  console.log("Cookie-free manifest HTTP: " + playlistResponse.status);
  console.log(
    "Manifest content-type: " + (playlistResponse.headers.get("content-type") || "unknown"),
  );
  console.log("Manifest looks like HLS: " + playlistText.trimStart().startsWith("#EXTM3U"));

  if (!playlistResponse.ok || !playlistText.trimStart().startsWith("#EXTM3U")) {
    console.log(
      "RESULT: Captured request is not accessible as an HLS manifest without browser cookies.",
    );
    process.exit(0);
  }

  // Resolve the first variant playlist if this is a master playlist.
  const lines = playlistText
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  let nextUri = null;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("#EXT-X-STREAM-INF")) {
      nextUri = lines.slice(i + 1).find((x) => !x.startsWith("#")) || null;
      break;
    }
  }

  if (nextUri) {
    playlistUrl = new URL(nextUri, playlistResponse.url || streamUrl).href;
    try {
      playlistResponse = await fetch(playlistUrl, { headers, redirect: "follow" });
      playlistText = await playlistResponse.text();
    } catch (_error) {
      console.log("Variant playlist request: NETWORK ERROR (details suppressed).");
      console.log("RESULT: Master manifest works, but variant playlist could not be fetched.");
      process.exit(0);
    }
    console.log("Variant playlist HTTP: " + playlistResponse.status);
    console.log(
      "Variant playlist looks like HLS: " + playlistText.trimStart().startsWith("#EXTM3U"),
    );
    if (!playlistResponse.ok || !playlistText.trimStart().startsWith("#EXTM3U")) {
      console.log("RESULT: Master manifest works, but variant playlist is inaccessible.");
      process.exit(0);
    }
  }

  let segmentUri = null;
  for (const line of playlistText.split(/\r?\n/).map((x) => x.trim())) {
    if (line && !line.startsWith("#")) {
      segmentUri = line;
      break;
    }
  }

  if (!segmentUri) {
    console.log("RESULT: HLS manifest is readable but contains no media segment URI.");
    process.exit(0);
  }

  const segmentUrl = new URL(segmentUri, playlistResponse.url || playlistUrl).href;
  try {
    const segmentResponse = await fetch(segmentUrl, { headers, redirect: "follow" });
    const sample = await readSmall(segmentResponse, 2048);
    console.log("Cookie-free first segment HTTP: " + segmentResponse.status);
    console.log(
      "Segment content-type: " + (segmentResponse.headers.get("content-type") || "unknown"),
    );
    console.log("Segment bytes sampled: " + sample.length);
    console.log(
      "RESULT: " +
        (segmentResponse.ok && sample.length > 0
          ? "SUCCESS - first media segment is accessible without Chromium cookies."
          : "Manifest is accessible, but first media segment failed without Chromium cookies."),
    );
  } catch (_error) {
    console.log("First segment request: NETWORK ERROR (details suppressed).");
    console.log("RESULT: Manifest works, but segment access failed.");
  }
}

main().catch((_error) => {
  console.error("Probe failed (details suppressed to protect the share link).");
  process.exit(1);
});
