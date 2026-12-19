import { GIFEncoder, quantize, applyPalette } from 'gifenc';

// Twitch's limits for animated emotes.
export const ANIMATED_MAX_FRAMES = 60;
export const ANIMATED_MAX_BYTES = 512 * 1024;

const DEFAULT_FRAME_DELAY_MS = 100;
// Browsers play frames with a shorter delay than this at 100ms instead.
const MIN_FRAME_DELAY_MS = 20;
const ALPHA_THRESHOLD = 128;

/**
 * Opens an image file and returns an ImageDecoder if the file is animated and this browser can
 * decode it frame by frame. Returns null otherwise, in which case the file should be handled as
 * a static image.
 */
export async function openAnimation(file) {
  if (typeof window.ImageDecoder === 'undefined' || !file.type) {
    return null;
  }
  if (!(await window.ImageDecoder.isTypeSupported(file.type))) {
    return null;
  }
  const decoder = new window.ImageDecoder({
    data: await file.arrayBuffer(),
    type: file.type,
    preferAnimation: true,
  });
  await decoder.tracks.ready;
  await decoder.completed;
  const track = decoder.tracks.selectedTrack;
  if (!track || !track.animated || track.frameCount < 2) {
    decoder.close();
    return null;
  }
  return decoder;
}

/**
 * Decodes every frame of an animation, calling onFrame(videoFrame, index, keptCount) for each
 * frame that is kept. At most ANIMATED_MAX_FRAMES frames are kept, spread evenly over the
 * animation. Returns the delay in milliseconds of each kept frame, with the time of dropped
 * frames added to the kept frame shown before them.
 */
export async function decodeFrames(decoder, onFrame) {
  const frameCount = decoder.tracks.selectedTrack.frameCount;
  const keptCount = Math.min(frameCount, ANIMATED_MAX_FRAMES);
  const delays = [];
  for (let i = 0; i < frameCount; i++) {
    const { image } = await decoder.decode({ frameIndex: i });
    const delay = image.duration ? image.duration / 1000 : DEFAULT_FRAME_DELAY_MS;
    const slot = Math.floor(i * keptCount / frameCount);
    try {
      if (slot === delays.length) {
        delays.push(delay);
        await onFrame(image, slot, keptCount);
      }
      else {
        delays[delays.length - 1] += delay;
      }
    }
    finally {
      image.close();
    }
  }
  return delays;
}

/**
 * GIF only has on/off transparency, so make every pixel either fully transparent or fully
 * opaque. Modifies the RGBA data in place.
 */
export function flattenAlpha(rgba) {
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] < ALPHA_THRESHOLD) {
      rgba[i] = 0;
      rgba[i + 1] = 0;
      rgba[i + 2] = 0;
      rgba[i + 3] = 0;
    }
    else {
      rgba[i + 3] = 255;
    }
  }
}

// Building a palette takes several seconds when an animation uses most of the color space, so
// past this many distinct 16-bit colors a coarser, much faster color precision is used.
const MAX_PRECISE_QUANTIZE_COLORS = 16384;

function countDistinctColors(rgba) {
  const seen = new Uint8Array(65536);
  let count = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const key = ((rgba[i] & 0xf8) << 8) | ((rgba[i + 1] & 0xfc) << 3) | (rgba[i + 2] >> 3);
    if (seen[key] === 0) {
      seen[key] = 1;
      count++;
    }
  }
  return count;
}

/**
 * Encodes frames into a GIF with a single shared palette.
 * frames: [{ data: RGBA bytes with flattened alpha, delay: milliseconds }]
 */
export function encodeGif(frames, size, maxColors) {
  let opaqueCount = 0;
  let totalCount = 0;
  for (const frame of frames) {
    totalCount += frame.data.length / 4;
    for (let i = 3; i < frame.data.length; i += 4) {
      if (frame.data[i] !== 0) {
        opaqueCount++;
      }
    }
  }
  const hasTransparency = opaqueCount < totalCount;

  // Build the palette from opaque pixels only so transparency doesn't take colors away.
  const opaque = new Uint8Array(opaqueCount * 4);
  let offset = 0;
  for (const frame of frames) {
    const data = frame.data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] !== 0) {
        opaque[offset] = data[i];
        opaque[offset + 1] = data[i + 1];
        opaque[offset + 2] = data[i + 2];
        opaque[offset + 3] = 255;
        offset += 4;
      }
    }
  }
  let colors = [];
  if (opaqueCount > 0) {
    colors = quantize(opaque, hasTransparency ? maxColors - 1 : maxColors, {
      format: countDistinctColors(opaque) > MAX_PRECISE_QUANTIZE_COLORS ? 'rgb444' : 'rgb565',
    });
  }
  if (colors.length === 0) {
    colors = [[0, 0, 0]];
  }
  const transparentIndex = colors.length;
  const palette = hasTransparency ? [...colors, [0, 0, 0]] : colors;

  const gif = GIFEncoder();
  frames.forEach((frame, frameIndex) => {
    const index = applyPalette(frame.data, colors);
    if (hasTransparency) {
      for (let i = 0; i < index.length; i++) {
        if (frame.data[i * 4 + 3] === 0) {
          index[i] = transparentIndex;
        }
      }
    }
    gif.writeFrame(index, size, size, {
      palette: frameIndex === 0 ? palette : null,
      delay: Math.max(MIN_FRAME_DELAY_MS, frame.delay),
      transparent: hasTransparency,
      transparentIndex: hasTransparency ? transparentIndex : 0,
      // Clear each frame before the next one so transparent areas don't show old frames.
      dispose: hasTransparency ? 2 : 1,
      repeat: 0,
    });
  });
  gif.finish();
  return gif.bytes();
}

function halveFrames(frames) {
  const halved = [];
  for (let i = 0; i < frames.length; i += 2) {
    const next = frames[i + 1];
    halved.push({ data: frames[i].data, delay: frames[i].delay + (next ? next.delay : 0) });
  }
  return halved;
}

/**
 * Encodes frames into a GIF of at most maxBytes, first by using fewer colors and then by
 * dropping frames. onPass(passNumber) is called before each attempt after the first.
 * Returns a Blob. If the limit can't be met, the smallest attempt is returned.
 */
export async function encodeGifWithinLimit(frames, size, maxBytes, onPass) {
  let colors = 256;
  let pass = 0;
  let smallest = null;
  for (;;) {
    const bytes = encodeGif(frames, size, colors);
    if (smallest === null || bytes.length < smallest.length) {
      smallest = bytes;
    }
    if (bytes.length <= maxBytes) {
      break;
    }
    if (colors > 32) {
      colors /= 2;
    }
    else if (frames.length > 2) {
      frames = halveFrames(frames);
      colors = 256;
    }
    else {
      break;
    }
    if (onPass) {
      onPass(++pass);
    }
    // Let the page update between attempts.
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  return new Blob([smallest], { type: 'image/gif' });
}
