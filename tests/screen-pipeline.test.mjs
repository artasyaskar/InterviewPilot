import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ScreenContextService } = require('../dist-electron/main/services/screenContextService.js');

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function charAccuracy(expected, actual) {
  const normA = expected.replace(/\s+/g, ' ').trim();
  const normB = actual.replace(/\s+/g, ' ').trim();
  const maxLen = Math.max(normA.length, normB.length, 1);
  return 1 - levenshtein(normA, normB) / maxLen;
}

function generateTestFramesWithPython() {
  const pyScript = `
import base64, io, json
from PIL import Image, ImageDraw, ImageFont, ImageOps

def get_font(size):
    for p in [r"C:\\Windows\\Fonts\\consola.ttf", r"C:\\Windows\\Fonts\\cour.ttf"]:
        try:
            return ImageFont.truetype(p, size)
        except Exception:
            pass
    return ImageFont.load_default()

def build_payload(img, dark_mode=True):
    # Full PNG + JPEG
    png_buf = io.BytesIO()
    img.save(png_buf, format="PNG")
    # Simulate preparePngForOcr dark-mode inversion
    ocr_img = ImageOps.invert(img.convert("RGB")) if dark_mode else img.convert("RGB")
    ocr_buf = io.BytesIO()
    ocr_img.save(ocr_buf, format="PNG")
    jpg_buf = io.BytesIO()
    img.convert("RGB").save(jpg_buf, format="JPEG", quality=82)
    # 320x180 BGRA raw buffer for computeTileDiff & dHash
    small = img.resize((320, 180)).convert("RGBA")
    r, g, b, a = small.split()
    bgra = Image.merge("RGBA", (b, g, r, a)).tobytes()
    return {
        "png_b64": base64.b64encode(png_buf.getvalue()).decode(),
        "ocr_png_b64": base64.b64encode(ocr_buf.getvalue()).decode(),
        "jpg_b64": base64.b64encode(jpg_buf.getvalue()).decode(),
        "bgra_b64": base64.b64encode(bgra).decode(),
        "meanLuma": 24 if dark_mode else 245,
        "invertedDarkMode": dark_mode,
        "width": img.width,
        "height": img.height,
    }

font = get_font(22)
frames = {}

# 1. Dark-mode Python code (with 4-space and 8-space indentation + ==, !=, <=, {})
py_lines = [
    "def two_sum(nums, target):",
    "    seen = {}",
    "    for idx, val in enumerate(nums):",
    "        diff = target - val",
    "        if diff in seen and idx != seen[diff]:",
    "            return [seen[diff], idx]",
    "        seen[val] = idx",
    "    return []",
]
img1 = Image.new("RGB", (1280, 720), (18, 20, 28))
d1 = ImageDraw.Draw(img1)
y = 60
for ln in py_lines:
    d1.text((80, y), ln, fill=(232, 238, 248), font=font)
    y += 38
frames["dark_python"] = build_payload(img1, dark_mode=True)

# 1b. Single-line 2-char edit (== vs != changed on line 5: != -> ==)
img1b = img1.copy()
d1b = ImageDraw.Draw(img1b)
d1b.rectangle([60, 60 + 4 * 38 - 2, 1100, 60 + 4 * 38 + 34], fill=(18, 20, 28))
d1b.text((80, 60 + 4 * 38), "        if diff in seen and idx == seen[diff]:", fill=(232, 238, 248), font=font)
frames["dark_python_edit"] = build_payload(img1b, dark_mode=True)

# 2. Light-mode LeetCode problem statement + constraints
prob_lines = [
    "1. Two Sum",
    "Given an array of integers nums and an integer target,",
    "return indices of the two numbers such that they add up to target.",
    "Example 1: Input: nums = [2, 7, 11, 15], target = 9 -> Output: [0, 1]",
    "Constraints: 2 <= len(nums) <= 10000",
]
img2 = Image.new("RGB", (1280, 720), (250, 251, 253))
d2 = ImageDraw.Draw(img2)
y = 70
for ln in prob_lines:
    d2.text((70, y), ln, fill=(20, 24, 34), font=font)
    y += 40
frames["leetcode_problem"] = build_payload(img2, dark_mode=False)

# 3. Dark-mode terminal Traceback + IndexError
err_lines = [
    "Traceback (most recent call last):",
    '  File "main.py", line 14, in solve',
    "    result = items[idx + 1]",
    "IndexError: list index out of range",
]
img3 = Image.new("RGB", (1280, 720), (15, 15, 22))
d3 = ImageDraw.Draw(img3)
y = 80
for ln in err_lines:
    d3.text((65, y), ln, fill=(255, 165, 165), font=font)
    y += 40
frames["terminal_error"] = build_payload(img3, dark_mode=True)

print(json.dumps(frames))
`;
  const raw = execFileSync('python', ['-'], { input: pyScript, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  const parsed = JSON.parse(raw);
  const toFrame = (item, ocrOverride = null) => ({
    jpegBuffer: Buffer.from(item.jpg_b64, 'base64'),
    pngBuffer: Buffer.from(ocrOverride || item.ocr_png_b64, 'base64'),
    dataUrl: `data:image/jpeg;base64,${item.jpg_b64}`,
    base64: item.jpg_b64,
    thumbnailDataUrl: `data:image/jpeg;base64,${item.jpg_b64}`,
    smallBgra: Buffer.from(item.bgra_b64, 'base64'),
    smallWidth: 320,
    smallHeight: 180,
    width: item.width,
    height: item.height,
    displayId: 'test_display_1',
    scaleFactor: 1,
    timestamp: Date.now(),
    _meta: item,
  });

  return {
    darkPython: toFrame(parsed.dark_python),
    darkPythonEdit: toFrame(parsed.dark_python_edit),
    leetcodeProblem: toFrame(parsed.leetcode_problem),
    terminalError: toFrame(parsed.terminal_error),
  };
}

test('Screen Context Pipeline: Real WinRT OCR Accuracy, Indentation, Tile-Diff & Opaque IDs', async (t) => {
  const frames = generateTestFramesWithPython();

  const stubProvider = {
    async captureActiveDisplay() {
      return frames.darkPython;
    },
    preparePngForOcr(pngBuffer) {
      return {
        pngBase64: pngBuffer.toString('base64'),
        invertedDarkMode: true,
        meanLuma: 24,
      };
    },
  };

  const svc = new ScreenContextService(stubProvider, 'sess_TEST');
  t.after(() => {
    svc.stopMonitoring();
  });

  // 1. Dark-mode Python extraction via real Windows.Media.Ocr
  const envPy = await svc.extractFromFrame(
    frames.darkPython,
    { hwnd: '0x1001', process_name: 'Code.exe', title: 'two_sum.py - Visual Studio Code' },
    'manual_refresh',
    true
  );

  assert.match(envPy.screenshot.screenshot_id, /^scr_[0-9a-f]{32}$/, 'screenshot_id must be 128-bit opaque');
  assert.equal(envPy.active_window.app_category, 'ide');
  assert.ok(envPy.detected_regions.length >= 1, 'Expected at least 1 OCR region');

  const fullExtractedPy = envPy.detected_regions.map((r) => r.formatted_text).join('\n');
  const expectedPy = [
    'def two_sum(nums, target):',
    '    seen = {}',
    '    for idx, val in enumerate(nums):',
    '        diff = target - val',
    '        if diff in seen and idx != seen[diff]:',
    '            return [seen[diff], idx]',
    '        seen[val] = idx',
    '    return []',
  ].join('\n');

  const pyAcc = charAccuracy(expectedPy, fullExtractedPy);
  const pyLinesRecovered = envPy.detected_regions.reduce((s, r) => s + r.lines.length, 0);
  const indentedLines = envPy.detected_regions.flatMap((r) => r.lines).filter((l) => l.indent_spaces > 0);

  console.log(
    `[ScreenTest] Dark Python OCR: charAcc=${(pyAcc * 100).toFixed(1)}% | lines=${pyLinesRecovered}/8 | indented=${indentedLines.length} | role=${envPy.detected_regions[0].role_hint} | ms=${envPy.processing_time_ms}`
  );
  assert.ok(pyAcc >= 0.9, `Expected >=90% char accuracy on dark Python OCR, got ${(pyAcc * 100).toFixed(1)}%`);
  assert.ok(pyLinesRecovered >= 7, `Expected >=7/8 Python lines, got ${pyLinesRecovered}`);
  assert.ok(indentedLines.length >= 4, 'Expected spatial indentation spaces > 0 on nested Python lines');
  assert.equal(envPy.detected_regions[0].role_hint, 'code_editor');

  // 2. Tile-diff sensitivity: identical frame -> 0 dirty tiles, 2-char edit -> >= 1 dirty tile
  const sameDiff = svc.computeTileDiff(frames.darkPython.smallBgra, 320, 180);
  assert.equal(sameDiff.dirtyTiles, 0, 'Identical consecutive frame must have 0 dirty tiles');

  const editDiff = svc.computeTileDiff(frames.darkPythonEdit.smallBgra, 320, 180);
  console.log(`[ScreenTest] 16x16 Tile-Diff: identical=${sameDiff.dirtyTiles}, single-line != -> == edit=${editDiff.dirtyTiles}`);
  assert.ok(editDiff.dirtyTiles >= 1, `Single-line 2-char operator edit must trigger dirtyTiles >= 1, got ${editDiff.dirtyTiles}`);

  // 3. LeetCode Problem extraction & role hint
  const envProb = await svc.extractFromFrame(
    frames.leetcodeProblem,
    { hwnd: '0x2002', process_name: 'chrome.exe', title: 'Two Sum - LeetCode' },
    'window_switch',
    true
  );
  assert.equal(envProb.active_window.app_category, 'browser_coding');
  const probText = envProb.detected_regions.map((r) => r.formatted_text).join('\n');
  const expectedProb = [
    '1. Two Sum',
    'Given an array of integers nums and an integer target,',
    'return indices of the two numbers such that they add up to target.',
    'Example 1: Input: nums = [2, 7, 11, 15], target = 9 -> Output: [0, 1]',
    'Constraints: 2 <= len(nums) <= 10000',
  ].join('\n');
  const probAcc = charAccuracy(expectedProb, probText);
  console.log(`[ScreenTest] Problem OCR: charAcc=${(probAcc * 100).toFixed(1)}% | role=${envProb.detected_regions[0]?.role_hint} | ms=${envProb.processing_time_ms}`);
  assert.ok(probAcc >= 0.9, `Expected >=90% char accuracy on Problem OCR, got ${(probAcc * 100).toFixed(1)}% | actual=${probText}`);
  assert.equal(envProb.detected_regions[0].role_hint, 'problem_statement');

  // 4. Terminal Traceback extraction & terminal_error role classification
  const envErr = await svc.extractFromFrame(
    frames.terminalError,
    { hwnd: '0x3003', process_name: 'WindowsTerminal.exe', title: 'PowerShell' },
    'window_switch',
    true
  );
  assert.equal(envErr.active_window.app_category, 'terminal');
  const errText = envErr.detected_regions.map((r) => r.formatted_text).join('\n');
  assert.match(errText, /IndexError/i);
  assert.equal(envErr.detected_regions[0].role_hint, 'terminal_error');
});
