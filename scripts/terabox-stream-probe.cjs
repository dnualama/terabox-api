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
const MAX_SEGMENT_BYTES = 32 * 1024 * 1024;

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
  return {
    variants,
    segments: lines.filter((line) => line && !line.startsWith("#")),
  };
}

async function fetchPlaylist(url, headers) {
  const response = await fetch(url, { headers, redirect: "follow" });
  const body = await response.text();
  return { response, body, finalUrl: response.url || url };
}

function inspectMedia(bytes) {
  if (bytes.length >= 8 && bytes.toString("ascii", 4, 8) === "ftyp") return "MP4/fMP4";
  if (bytes.length >= 1 && bytes[0] === 0x47) return "MPEG-TS (sync byte)";
  return "unknown media container";
}

async function downloadCompleteSegment(url, headers) {
  const response = await fetch(url, { headers, redirect: "follow" });
  if (!response.ok) {
    return { ok: false, status: response.status, bytes: 0, type: "unavailable" };
  }
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (declaredLength > MAX_SEGMENT_BYTES) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, status: response.status, bytes: 0, type: "over safety limit" };
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_SEGMENT_BYTES) {
    return { ok: false, status: response.status, bytes: buffer.length, type: "invalid size" };
  }
  return {
    ok: true,
    status: response.status,
    bytes: buffer.length,
    type: response.headers.get("content-type") || "unknown",
    buffer,
  };
}

async function main() {
  let capturedUrl = null;
  let finalHost = "";
  let pageTitleAvailable = false;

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
      pageTitleAvailable = Boolean(await page.title().catch(() => ""));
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
    console.log("Page title available: " + pageTitleAvailable);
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

  let testedHls = 0;
  let allFullSegmentsPassed = true;
  let delayed480Url = null;
  let delayed480SegmentUrl = null;

  for (const quality of qualities) {
    const candidateUrl = capturedUrl.replace("M3U8_SUBTITLE_SRT", quality.token);
    if (candidateUrl === capturedUrl) continue;

    let playlist;
    try {
      playlist = await fetchPlaylist(candidateUrl, headers);
    } catch (_error) {
      console.log(`${quality.label} manifest: NETWORK ERROR`);
      if (quality.label === "360p" || quality.label === "480p") allFullSegmentsPassed = false;
      continue;
    }

    const isHls = playlist.response.ok && playlist.body.trimStart().startsWith("#EXTM3U");
    console.log(`${quality.label} manifest HTTP: ${playlist.response.status}`);
    console.log(
      `${quality.label} content-type: ${playlist.response.headers.get("content-type") || "unknown"}`,
    );
    console.log(`${quality.label} manifest is HLS: ${isHls}`);

    if (!isHls) {
      const trimmedBody = playlist.body.trimStart();
      const bodyType = trimmedBody.startsWith("<")
        ? "HTML/XML-like response"
        : trimmedBody.startsWith("{") || trimmedBody.startsWith("[")
          ? "JSON-like response"
          : "other non-HLS response";
      console.log(`${quality.label} response classification: ${bodyType}`);
      continue;
    }

    testedHls++;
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
          if (quality.label === "360p" || quality.label === "480p") allFullSegmentsPassed = false;
          continue;
        }
        mediaPlaylistUrl = variantResult.finalUrl;
        mediaSegments = parsePlaylist(variantResult.body).segments;
      } catch (_error) {
        console.log(`${quality.label} selected variant: NETWORK ERROR`);
        if (quality.label === "360p" || quality.label === "480p") allFullSegmentsPassed = false;
        continue;
      }
    }

    if (!mediaSegments.length) {
      console.log(`${quality.label} media segments: none found`);
      if (quality.label === "360p" || quality.label === "480p") allFullSegmentsPassed = false;
      continue;
    }

    if (quality.label === "480p") {
      delayed480Url = candidateUrl;
      delayed480SegmentUrl = new URL(mediaSegments[0], mediaPlaylistUrl).href;
    }

    const buffers = [];
    let qualityPassed = true;
    for (let i = 0; i < Math.min(3, mediaSegments.length); i++) {
      try {
        const segmentUrl = new URL(mediaSegments[i], mediaPlaylistUrl).href;
        const segment = await downloadCompleteSegment(segmentUrl, headers);
        const ok = segment.ok && segment.bytes > 0;
        if (ok) buffers.push(segment.buffer);
        else qualityPassed = false;
        console.log(
          `${quality.label} full segment ${i + 1}: HTTP ${segment.status}, bytes ${segment.bytes}, type ${segment.type}, ${ok ? "OK" : "FAILED"}`,
        );
      } catch (_error) {
        qualityPassed = false;
        console.log(`${quality.label} full segment ${i + 1}: NETWORK ERROR`);
      }
    }

    if (buffers.length) {
      const joined = Buffer.concat(buffers);
      console.log(`${quality.label} combined segment bytes: ${joined.length}`);
      console.log(`${quality.label} combined media signature: ${inspectMedia(joined)}`);
      console.log(
        `${quality.label} in-memory concatenation: ${qualityPassed && buffers.length === Math.min(3, mediaSegments.length) ? "SUCCESS" : "INCOMPLETE"}`,
      );
    }
    if ((quality.label === "360p" || quality.label === "480p") && !qualityPassed) {
      allFullSegmentsPassed = false;
    }
  }

  if (delayed480Url && delayed480SegmentUrl) {
    console.log("Delayed access test: waiting 60 seconds before rechecking 480p.");
    await new Promise((resolve) => setTimeout(resolve, 60000));
    try {
      const delayedPlaylist = await fetchPlaylist(delayed480Url, headers);
      const manifestOk =
        delayedPlaylist.response.ok && delayedPlaylist.body.trimStart().startsWith("#EXTM3U");
      console.log(`Delayed 480p manifest HTTP: ${delayedPlaylist.response.status}`);
      console.log(`Delayed 480p manifest HLS: ${manifestOk}`);
      const delayedSegment = await downloadCompleteSegment(delayed480SegmentUrl, headers);
      console.log(
        `Delayed 480p first segment: HTTP ${delayedSegment.status}, bytes ${delayedSegment.bytes}, ${delayedSegment.ok ? "OK" : "FAILED"}`,
      );
    } catch (_error) {
      console.log("Delayed 480p recheck: NETWORK ERROR");
    }
  } else {
    console.log("Delayed access test: skipped because 480p playlist or segment was unavailable.");
  }

  console.log(
    "RESULT: " +
      (testedHls
        ? `HLS manifests tested: ${testedHls}; full 360p/480p segment check: ${allFullSegmentsPassed ? "PASSED" : "INCOMPLETE OR FAILED"}.`
        : "No tested quality variant returned an accessible HLS manifest."),
  );
}

main().catch((_error) => {
  console.error("Probe failed (details suppressed to protect the share link).");
  process.exit(1);
});
