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

console.log(`::add-mask::${shareUrl}`);

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

async function readSmall(response, limit = 1024) {
  const reader = response.body?.getReader();
  if (!reader) return 0;
  let size = 0;
  while (size < limit) {
    const { value, done } = await reader.read();
    if (done) break;
    size += Math.min(value.length, limit - size);
    if (size >= limit) break;
  }
  await reader.cancel().catch(() => {});
  return size;
}

function parsePlaylist(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("#EXT-X-STREAM-INF")) {
      const uri = lines.slice(i + 1).find((line) => line && !line.startsWith("#"));
      const resolution = lines[i].match(/RESOLUTION=(\d+x\d+)/)?.[1] || "unknown";
      const bandwidth = lines[i].match(/BANDWIDTH=(\d+)/)?.[1] || "unknown";
      if (uri) variants.push({ uri, resolution, bandwidth });
    }
  }
  const segments = lines.filter((line) => line && !line.startsWith("#"));
  return { variants, segments };
}

async function fetchPlaylist(url, headers) {
  const response = await fetch(url, { headers, redirect: "follow" });
  const body = await response.text();
  return { response, body, finalUrl: response.url || url };
}

async function main() {
  let capturedUrl = null;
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
      if (!capturedUrl && url.includes("/share/streaming") && url.includes("M3U8_SUBTITLE_SRT")) {
        capturedUrl = url;
      }
    });

    try {
      await page.goto(shareUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(35000);
      browserTitle = await page.title().catch(() => "");
      finalHost = new URL(page.url()).host;
    } catch (_error) {
      console.log("Browser navigation: failed or timed out (details suppressed).");
      try {
        finalHost = new URL(page.url()).host;
      } catch {
        // Final URL may be unavailable.
      }
    }

    console.log(
      "Browser capture: " + (capturedUrl ? "FOUND /share/streaming request" : "NOT FOUND"),
    );
    console.log("Browser final host: " + (finalHost || "unavailable"));
    console.log("Page title available: " + Boolean(browserTitle));
  } finally {
    await browser.close();
  }

  if (!capturedUrl) {
    console.log("RESULT: No HLS request was captured during browser page load.");
    process.exit(0);
  }

  const headers = {
    "User-Agent": UA,
    Referer: shareUrl,
    Origin: "https://www.terabox.com",
    Accept: "*/*",
  };

  const qualities = [
    { label: "360p", token: "M3U8_FLV_264_360" },
    { label: "480p", token: "M3U8_FLV_264_480" },
    { label: "720p", token: "M3U8_FLV_264_720" },
    { label: "1080p", token: "M3U8_FLV_264_1080" },
  ];

  let successfulQuality = false;
  for (const quality of qualities) {
    const candidateUrl = capturedUrl.replace("M3U8_SUBTITLE_SRT", quality.token);
    if (candidateUrl === capturedUrl) continue;

    let playlist;
    try {
      playlist = await fetchPlaylist(candidateUrl, headers);
    } catch (_error) {
      console.log(`${quality.label} manifest: NETWORK ERROR`);
      continue;
    }

    const isHls = playlist.response.ok && playlist.body.trimStart().startsWith("#EXTM3U");
    console.log(`${quality.label} manifest HTTP: ${playlist.response.status}`);
    console.log(`${quality.label} manifest is HLS: ${isHls}`);
    if (!isHls) continue;

    successfulQuality = true;
    const parsed = parsePlaylist(playlist.body);
    let mediaPlaylistUrl = playlist.finalUrl;
    let mediaSegments = parsed.segments;

    if (parsed.variants.length) {
      console.log(`${quality.label} master variants: ${parsed.variants.length}`);
      for (const variant of parsed.variants) {
        console.log(
          `${quality.label} available variant: resolution=${variant.resolution}, bandwidth=${variant.bandwidth}`,
        );
      }
      const selected = [...parsed.variants].sort((a, b) => {
        const height = (value) => Number(value.resolution.split("x")[1]) || 0;
        return height(b) - height(a);
      })[0];
      try {
        const variantResult = await fetchPlaylist(
          new URL(selected.uri, playlist.finalUrl).href,
          headers,
        );
        console.log(`${quality.label} selected variant HTTP: ${variantResult.response.status}`);
        if (!variantResult.response.ok || !variantResult.body.trimStart().startsWith("#EXTM3U")) {
          console.log(`${quality.label} selected variant is not accessible.`);
          continue;
        }
        mediaPlaylistUrl = variantResult.finalUrl;
        mediaSegments = parsePlaylist(variantResult.body).segments;
      } catch (_error) {
        console.log(`${quality.label} selected variant: NETWORK ERROR`);
        continue;
      }
    }

    if (!mediaSegments.length) {
      console.log(`${quality.label} media segments: none found`);
      continue;
    }

    const toCheck = mediaSegments.slice(0, 3);
    let passed = 0;
    for (let i = 0; i < toCheck.length; i++) {
      try {
        const segmentUrl = new URL(toCheck[i], mediaPlaylistUrl).href;
        const response = await fetch(segmentUrl, { headers, redirect: "follow" });
        const bytes = await readSmall(response);
        const ok = response.ok && bytes > 0;
        if (ok) passed++;
        console.log(
          `${quality.label} segment ${i + 1}: HTTP ${response.status}, sampled bytes ${bytes}, ${ok ? "OK" : "FAILED"}`,
        );
      } catch (_error) {
        console.log(`${quality.label} segment ${i + 1}: NETWORK ERROR`);
      }
    }
    console.log(`${quality.label} consecutive segments passed: ${passed}/${toCheck.length}`);
  }

  console.log(
    "RESULT: " +
      (successfulQuality
        ? "HLS quality variants were tested; inspect per-quality segment results above."
        : "No tested quality variant returned an accessible HLS manifest."),
  );
}

main().catch((_error) => {
  console.error("Probe failed (details suppressed to protect the share link).");
  process.exit(1);
});
