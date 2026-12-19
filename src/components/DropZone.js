import './DropZone.css';
import Button from "./Button";
import {useRef, useState} from "react";
import ProgressBar from "./ProgressBar";
import Pica from 'pica';
import * as iq from 'image-q';
import JSZip from "jszip";
import { saveAs } from 'file-saver';
import TwitchPreview from "./TwitchPreview";
import image from "../image.svg";
import ResizedImage from "./ResizedImage";
import { ANIMATED_MAX_BYTES, decodeFrames, encodeGifWithinLimit, flattenAlpha, openAnimation } from "../animatedGif";

const STATIC_MAX_BYTES = 25000;

function DropZone() {
  const [draggingFile, setDraggingFile] = useState(false);
  const [progress, setProgress] = useState(0);
  const [loadingText, setLoadingText] = useState('');
  const [sourceImageUrl, setSourceImageUrl] = useState('');
  const [fileName, setFileName] = useState('');
  const [emotePreviewDataUrl, setEmotePreviewDataUrl] = useState('')
  const [badgePreviewDataUrl, setBadgePreviewDataUrl] = useState('');
  // When the source image is animated: emote size -> { blob, url } of the resized GIF.
  const [animatedEmotes, setAnimatedEmotes] = useState(null);

  const fileInputRef = useRef(null);
  const sourceImageRef = useRef(null);
  const sourceImageCanvasRef = useRef(null);

  const resized28Ref = useRef(null);
  const resized56Ref = useRef(null);
  const resized112Ref = useRef(null);
  const resized18Ref = useRef(null);
  const resized36Ref = useRef(null);
  const resized72Ref = useRef(null);
  const emoteCanvasRefs = [resized28Ref, resized56Ref, resized112Ref];
  const badgeCanvasRefs = [resized18Ref, resized36Ref, resized72Ref];
  const canvasRefs = [...emoteCanvasRefs, ...badgeCanvasRefs];

  const handleFile = async file => {
    setFileName(file.name.split('.')[0]);
    setProgress(1);
    setLoadingText('Loading image...');
    let decoder = null;
    try {
      decoder = await openAnimation(file);
    }
    catch (err) {
      console.error(err);
    }
    if (decoder !== null) {
      try {
        await processAnimation(decoder);
        return;
      }
      catch (err) {
        // Fall back to handling the file as a static image.
        console.error(err);
      }
      finally {
        decoder.close();
      }
    }
    setSourceImageUrl(URL.createObjectURL(file));
  };
  const handleChangeFile = e => {
    e.preventDefault();
    e.stopPropagation();
    if (e.target.files[0]) {
      handleFile(e.target.files[0]);
    }
  };
  const handleClickChooseFile = e => {
    fileInputRef.current.click();
  };
  const handleDragEnter = e => {
    e.preventDefault();
    e.stopPropagation();
    setDraggingFile(true);
  };
  const handleDragLeave = e => {
    e.preventDefault();
    e.stopPropagation();
    setDraggingFile(false);
  };
  const handleDragOver = e => {
    e.preventDefault();
    e.stopPropagation();
  };
  const handleDrop = e => {
    e.preventDefault();
    e.stopPropagation();
    setDraggingFile(false);
    if (e.dataTransfer.files[0]) {
      handleFile(e.dataTransfer.files[0]);
    }
  };
  // Draws an image or video frame centered on the square source canvas, preserving aspect ratio.
  const drawSourceImage = (source, width, height) => {
    let maxSideLength = Math.max(width, height);
    let sourceCanvas = sourceImageCanvasRef.current;
    if (sourceCanvas.width !== maxSideLength || sourceCanvas.height !== maxSideLength) {
      sourceCanvas.width = maxSideLength;
      sourceCanvas.height = maxSideLength;
    }
    let sourceImageCanvasContext = sourceCanvas.getContext('2d');
    sourceImageCanvasContext.clearRect(0, 0, maxSideLength, maxSideLength);
    let widthOffset = Math.round((maxSideLength - width) / 2);
    let heightOffset = Math.round((maxSideLength - height) / 2);
    sourceImageCanvasContext.drawImage(source, widthOffset, heightOffset);
  };
  // Reduces the number of colors in a canvas until its PNG is within Twitch's size limit.
  const compressCanvas = async canvas => {
    let compressionPass = 0;
    let colorsPower = 15;
    while (estimateCanvasFileSize(canvas) > STATIC_MAX_BYTES && colorsPower >= 0) {
      setLoadingText(`Compressing image... (Pass ${++compressionPass})`);
      let ctx = canvas.getContext('2d');
      let resizedPointContainer = iq.utils.PointContainer.fromHTMLCanvasElement(canvas);
      let palette = await iq.buildPalette([resizedPointContainer], { colors: Math.pow(2, colorsPower) });
      let imageData = ctx.createImageData(canvas.width, canvas.height);
      imageData.data.set(iq.applyPaletteSync(resizedPointContainer, palette).toUint8Array());
      ctx.putImageData(imageData, 0, 0);
      colorsPower -= 1;
    }
  };
  // Resizes the source canvas into each of the given canvases as static images.
  // onProgress(resized, withinSize) is called as canvases finish each stage.
  const processStatic = async (pica, refs, onProgress) => {
    let resized = 0;
    let withinSize = 0;
    onProgress(resized, withinSize);
    // Finish every resize before returning, since the caller may reuse the source canvas.
    await Promise.all(refs.map(canvasRef =>
      pica.resize(sourceImageCanvasRef.current, canvasRef.current, {
        quality: 3,
        alpha: true,
      }).then(() => {
        resized += 1;
        onProgress(resized, withinSize);
      })
    ));
    for (let canvasRef of refs) {
      await compressCanvas(canvasRef.current);
      if (canvasRef.current.width === 112) {
        setEmotePreviewDataUrl(canvasRef.current.toDataURL());
      }
      else if (canvasRef.current.width === 72) {
        setBadgePreviewDataUrl(canvasRef.current.toDataURL());
      }
      withinSize += 1;
      onProgress(resized, withinSize);
    }
  };
  const handleImageLoad = async e => {
    drawSourceImage(sourceImageRef.current, sourceImageRef.current.naturalWidth, sourceImageRef.current.naturalHeight);
    setProgress(10);
    await processStatic(new Pica(), canvasRefs, (resized, withinSize) => {
      setProgress(10 + ((resized / canvasRefs.length) * 70) + ((withinSize / canvasRefs.length) * 20));
      setLoadingText(`Resizing image... (${resized}/${canvasRefs.length})`);
    });
  };
  // Emotes become animated GIFs. Badges can't be animated, so they use the first frame.
  const processAnimation = async decoder => {
    const pica = new Pica();
    const emoteSizes = emoteCanvasRefs.map(canvasRef => canvasRef.current.width);
    const frames = {};
    const scratchContexts = {};
    for (let size of emoteSizes) {
      frames[size] = [];
      let scratchCanvas = document.createElement('canvas');
      scratchCanvas.width = size;
      scratchCanvas.height = size;
      scratchContexts[size] = scratchCanvas.getContext('2d', { willReadFrequently: true });
    }
    setProgress(5);
    const delays = await decodeFrames(decoder, async (image, index, frameCount) => {
      drawSourceImage(image, image.displayWidth, image.displayHeight);
      if (index === 0) {
        await processStatic(pica, badgeCanvasRefs, (resized, withinSize) => {
          setProgress(5 + ((resized + withinSize) / (badgeCanvasRefs.length * 2)) * 5);
          setLoadingText(`Resizing badges... (${resized}/${badgeCanvasRefs.length})`);
        });
      }
      setLoadingText(`Resizing frames... (${index + 1}/${frameCount})`);
      for (let size of emoteSizes) {
        await pica.resize(sourceImageCanvasRef.current, scratchContexts[size].canvas, {
          quality: 3,
          alpha: true,
        });
        let data = scratchContexts[size].getImageData(0, 0, size, size).data;
        flattenAlpha(data);
        frames[size].push({ data });
      }
      setProgress(10 + ((index + 1) / frameCount) * 70);
    });
    const results = {};
    for (let i = 0; i < emoteSizes.length; i++) {
      let size = emoteSizes[i];
      setLoadingText(`Encoding GIF... (${i + 1}/${emoteSizes.length})`);
      // Let the page update before encoding, which blocks until it's done.
      await new Promise(resolve => setTimeout(resolve, 0));
      frames[size].forEach((frame, frameIndex) => frame.delay = delays[frameIndex]);
      let blob = await encodeGifWithinLimit(frames[size], size, ANIMATED_MAX_BYTES, pass => {
        setLoadingText(`Compressing GIF... (${i + 1}/${emoteSizes.length}, Pass ${pass})`);
      });
      results[size] = { blob, url: URL.createObjectURL(blob) };
      setProgress(80 + ((i + 1) / emoteSizes.length) * 19);
    }
    setAnimatedEmotes(results);
    setEmotePreviewDataUrl(results[112].url);
    setProgress(100);
  };
  // Resolves to the file to save for one of the resized canvases.
  const getOutputFile = canvasRef => new Promise(resolve => {
    let size = canvasRef.current.width;
    if (animatedEmotes !== null && animatedEmotes[size]) {
      resolve({ name: `${fileName}@${size}.gif`, blob: animatedEmotes[size].blob });
    }
    else {
      canvasRef.current.toBlob(blob => resolve({ name: `${fileName}@${size}.png`, blob }));
    }
  });
  const handleSaveAll = async e => {
    let zip = new JSZip();
    let files = await Promise.all(canvasRefs.map(getOutputFile));
    for (let file of files) {
      zip.file(file.name, file.blob);
    }
    let zipData = await zip.generateAsync({ type: 'blob' });
    saveAs(zipData, `${fileName}.zip`);
  };
  const handleSaveImage = async canvasRef => {
    let file = await getOutputFile(canvasRef);
    saveAs(file.blob, file.name);
  };
  const handleClear = () => {
    window.location.reload();
  };
  const getFileSize = canvasRef => {
    if (canvasRef.current === null) {
      return 0;
    }
    let size = canvasRef.current.width;
    if (animatedEmotes !== null && animatedEmotes[size]) {
      return animatedEmotes[size].blob.size;
    }
    return estimateCanvasFileSize(canvasRef.current);
  };
  const renderResized = (canvasRef, size) => {
    let animated = animatedEmotes !== null && animatedEmotes[size];
    return (
      <div onClick={() => handleSaveImage(canvasRef)} style={{ cursor: 'pointer' }}>
        <ResizedImage size={size} ready={false} progressText={'Waiting...'} fileSize={bytesToKilobytes(getFileSize(canvasRef))}>
          {animated && <img src={animated.url} width={size} height={size} alt={`Animated emote at ${size}px`}/>}
          <canvas className={`ResizedCanvas By${size}`} width={size} height={size} ref={canvasRef}
                  style={animated ? { display: 'none' } : undefined}/>
        </ResizedImage>
      </div>
    );
  };
  return (
    <div className={
      'DropZone ' + (draggingFile ? ' Dragging' : '')
      + (progress > 0 && progress < 100 ? ' Loading' : '')
      + (progress === 100 ? ' Done' : '')
    }
         onDrop={handleDrop}
         onDragEnter={handleDragEnter}
         onDragLeave={handleDragLeave}
         onDragOver={handleDragOver}
    >
      <img className="SourceImage" src={sourceImageUrl} ref={sourceImageRef} onLoad={handleImageLoad} alt="Source"/>
      <canvas className="SourceImage" ref={sourceImageCanvasRef}/>
      <input id="ImageInput"
             type="file"
             accept="image/*"
             ref={fileInputRef}
             style={{display: 'none'}}
             onChange={handleChangeFile}
      />
      <div className="DropCallToAction">
        <img src={image} className={"ImageIcon"} />
        <h2>Drop your image here</h2>
        <span className={"Label"}>OR</span>
        <Button clickHandler={handleClickChooseFile}>Browse files</Button>
      </div>
      <div className="LoadingContainer">
        <h4>{loadingText}</h4>
        <ProgressBar progress={progress} />
      </div>
      <div className="ResizedContainer">
        <TwitchPreview emoteDataUrl={emotePreviewDataUrl} badgeDataUrl={badgePreviewDataUrl} />
        <div className={"Label"}>EMOTES</div>
        <div className="ResizedRow">
          {renderResized(resized112Ref, 112)}
          {renderResized(resized56Ref, 56)}
          {renderResized(resized28Ref, 28)}
        </div>
        <div className={"Label"}>BADGES</div>
        <div className="ResizedRow">
          {renderResized(resized72Ref, 72)}
          {renderResized(resized36Ref, 36)}
          {renderResized(resized18Ref, 18)}
        </div>
        <div className={"BottomBar"}>
          <p>You can click any of the images above to save it to your computer.</p>
          <div className={"ButtonContainer"}>
            <Button clickHandler={handleClear}>Clear</Button>
            <Button clickHandler={handleSaveAll}>Save all (.zip)</Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function estimateCanvasFileSize(canvas) {
  if (canvas === null) {
    return 0;
  }
  const imageDataHeader = 'data:image/png;base64,';
  return Math.round((canvas.toDataURL('image/png').length - imageDataHeader.length) * (3/4));
}

function bytesToKilobytes(bytes) {
  return (bytes / 1024).toFixed(2);
}

export default DropZone;
