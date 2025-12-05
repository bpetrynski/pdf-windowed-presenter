const { ipcRenderer, webFrame } = require('electron');
const pdfjsLib = require('pdfjs-dist/build/pdf');

// Set worker path
pdfjsLib.GlobalWorkerOptions.workerSrc = require.resolve('pdfjs-dist/build/pdf.worker.js');

const dropZone = document.getElementById('drop-zone');
const canvas = document.getElementById('the-canvas');
const ctx = canvas.getContext('2d');
const controlsHint = document.getElementById('controls-hint');
const openBtn = document.getElementById('open-btn');
const thumbnailContainer = document.getElementById('thumbnail-container');
const loader = document.getElementById('loader');

let pdfDoc = null;
let pageNum = 1;
let pageRendering = false;
let pageNumPending = null;
let scale = 1;
let canvasScaleX = 1; // Used for resize scaling

// Preloading
let pageCache = {}; // Cache rendered canvases? Or just page objects? PDF.js caches page objects. We can render ahead.
// Actually, caching canvases offscreen is better for instant switch.
let canvasCache = {};

function resetState() {
    pdfDoc = null;
    pageNum = 1;
    pageRendering = false;
    pageNumPending = null;
    pageCache = {};
    canvasCache = {};
    thumbnailContainer.innerHTML = '';
}

// Open Button
openBtn.addEventListener('click', () => {
    ipcRenderer.send('open-file-dialog');
});

// File opened via Menu or Dialog
ipcRenderer.on('file-opened', (event, path) => {
    loadPDF(path);
    dropZone.classList.add('hidden');
});

// Drag & Drop Handling
['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
    document.addEventListener(eventName, preventDefaults, false);
});

function preventDefaults(e) {
    e.preventDefault();
    e.stopPropagation();
}

document.addEventListener('dragover', (e) => {
    e.dataTransfer.dropEffect = 'copy';
});

document.addEventListener('drop', (e) => {
    const dt = e.dataTransfer;
    const files = dt.files;

    if (files.length > 0) {
        const file = files[0];
        if (file.type === 'application/pdf' || file.path.toLowerCase().endsWith('.pdf')) {
            loadPDF(file.path);
            dropZone.classList.add('hidden');
        } else {
            console.warn('Not a PDF file:', file.type, file.path);
            alert('Please drop a PDF file.');
        }
    }
});

function loadPDF(path) {
    resetState();
    // Hide canvas while loading and show loader
    canvas.classList.remove('visible');
    loader.classList.remove('hidden');

    const loadingTask = pdfjsLib.getDocument(path);
    loadingTask.promise.then(function (pdf) {
        pdfDoc = pdf;
        console.log('PDF loaded, pages:', pdfDoc.numPages);

        // Get first page to determine size (accounting for rotation)
        pdfDoc.getPage(1).then(function (page) {
            // Get viewport with rotation considered
            const viewport = page.getViewport({ scale: 1, rotation: page.rotate });
            console.log('Page 1 viewport (with rotation):', viewport.width, 'x', viewport.height);

            // Wait for the actual window resize event before rendering
            let hasRendered = false;
            const doRender = () => {
                if (hasRendered) return;
                hasRendered = true;
                window.removeEventListener('resize', onWindowResize);

                console.log('Window size:', window.innerWidth, 'x', window.innerHeight);
                const container = document.getElementById('pdf-container');
                console.log('Container size:', container.clientWidth, 'x', container.clientHeight);

                renderPage(pageNum, window.innerWidth, window.innerHeight).then(() => {
                    console.log('Page rendered');
                    // Hide loader and show canvas
                    loader.classList.add('hidden');
                    canvas.classList.add('visible');
                    // Generate thumbnails in background (don't await)
                    generateThumbnails();
                    preloadNeighbors();
                    showHint();
                }).catch(err => {
                    console.error('Render error:', err);
                    loader.classList.add('hidden');
                });
            };

            // Listen for actual window resize event
            const onWindowResize = () => {
                // Use requestAnimationFrame to ensure layout is updated
                requestAnimationFrame(doRender);
            };
            window.addEventListener('resize', onWindowResize);

            // Request window resize
            ipcRenderer.send('resize-me-please', { width: viewport.width, height: viewport.height });

            // Fallback timeout in case resize event doesn't fire (window already at correct size)
            setTimeout(doRender, 300);
        });

    }, function (reason) {
        console.error('PDF load error:', reason);
        loader.classList.add('hidden');
    });
}

function renderPage(num, overrideWidth, overrideHeight) {
    pageRendering = true;
    updateThumbnailSelection(num);

    return pdfDoc.getPage(num).then(function (page) {
        const container = document.getElementById('pdf-container');
        // Use override dimensions if provided, otherwise use container or window dimensions
        const containerWidth = overrideWidth || container.clientWidth || window.innerWidth;
        const containerHeight = overrideHeight || container.clientHeight || window.innerHeight;

        // Get viewport with rotation considered
        let viewport = page.getViewport({ scale: 1, rotation: page.rotate });
        const fitScale = Math.min(containerWidth / viewport.width, containerHeight / viewport.height);

        const dpr = window.devicePixelRatio || 1;
        const zoomBuffer = 1.5;
        const outputScale = fitScale * dpr * zoomBuffer;

        const actualViewport = page.getViewport({ scale: outputScale, rotation: page.rotate });

        // Reset canvas transform
        canvas.style.transform = 'none';
        canvas.style.width = 'auto';
        canvas.style.height = 'auto';

        canvas.height = actualViewport.height;
        canvas.width = actualViewport.width;

        const renderContext = {
            canvasContext: ctx,
            viewport: actualViewport
        };

        const renderTask = page.render(renderContext);

        return renderTask.promise.then(function () {
            pageRendering = false;
            if (pageNumPending !== null) {
                renderPage(pageNumPending);
                pageNumPending = null;
            }
        });
    });
}

function queueRenderPage(num) {
    if (pageRendering) {
        pageNumPending = num;
    } else {
        renderPage(num);
    }
}

function onPrevPage() {
    if (!pdfDoc || pageNum <= 1) return;
    pageNum--;
    queueRenderPage(pageNum);
    preloadNeighbors();
}

function onNextPage() {
    if (!pdfDoc || pageNum >= pdfDoc.numPages) return;
    pageNum++;
    queueRenderPage(pageNum);
    preloadNeighbors();
}

// Preloading Strategy (Simplified for stability)
// We just load the page objects into memory so they are ready to render.
function preloadNeighbors() {
    if (!pdfDoc) return;
    if (pageNum < pdfDoc.numPages) pdfDoc.getPage(pageNum + 1);
    if (pageNum > 1) pdfDoc.getPage(pageNum - 1);
}

// Thumbnails
async function generateThumbnails() {
    try {
        console.log('Generating thumbnails for', pdfDoc.numPages, 'pages');
        for (let i = 1; i <= pdfDoc.numPages; i++) {
            try {
                const page = await pdfDoc.getPage(i);
                const viewport = page.getViewport({ scale: 0.3 });
                console.log('Thumbnail', i, 'viewport:', viewport.width, 'x', viewport.height);

                // Create off-screen canvas
                const offCanvas = document.createElement('canvas');
                offCanvas.width = viewport.width;
                offCanvas.height = viewport.height;
                const offCtx = offCanvas.getContext('2d');

                // Render PDF to off-screen canvas
                await page.render({ canvasContext: offCtx, viewport: viewport }).promise;

                // Convert to image
                const imgDataUrl = offCanvas.toDataURL();
                console.log('Thumbnail', i, 'data URL length:', imgDataUrl.length);

                const wrapper = document.createElement('div');
                wrapper.className = 'thumbnail-wrapper';
                wrapper.id = `thumb-${i}`;
                wrapper.onclick = () => {
                    pageNum = i;
                    queueRenderPage(pageNum);
                };

                const img = document.createElement('img');
                img.className = 'thumbnail-canvas';
                img.src = imgDataUrl;
                img.style.width = '100%';

                const numSpan = document.createElement('span');
                numSpan.className = 'page-number';
                numSpan.innerText = i;

                wrapper.appendChild(img);
                wrapper.appendChild(numSpan);
                thumbnailContainer.appendChild(wrapper);
                console.log('Thumbnail', i, 'added');
            } catch (thumbError) {
                console.error('Error rendering thumbnail', i, ':', thumbError);
            }
        }
        updateThumbnailSelection(pageNum);
        console.log('Thumbnails done');
    } catch (error) {
        console.error('Error in generateThumbnails:', error);
    }
}

function updateThumbnailSelection(num) {
    const prev = document.querySelector('.thumbnail-wrapper.active');
    if (prev) prev.classList.remove('active');

    const curr = document.getElementById(`thumb-${num}`);
    if (curr) {
        curr.classList.add('active');
        curr.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
}

// Input Handling
document.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        onPrevPage();
        e.preventDefault();
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        onNextPage();
        e.preventDefault();
    }
});

// Gesture / Wheel
document.addEventListener('wheel', (e) => {
    if (e.ctrlKey) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        if (e.deltaX > 50) onNextPage();
        else if (e.deltaX < -50) onPrevPage();
    }
}, { passive: true });

// Enable pinch zoom
webFrame.setVisualZoomLevelLimits(1, 4);

// Resize Debounce & Graceful Scaling
let resizeTimeout;
window.addEventListener('resize', () => {
    if (!pdfDoc) return;

    // Optional: Visual scaling during resize to prevent white gaps
    // (CSS fit object-fit contain usually handles this if width/height are 100%)

    clearTimeout(resizeTimeout);
    resizeTimeout = setTimeout(() => {
        renderPage(pageNum); // Re-render at new high-res quality
    }, 200); // 200ms debounce
});

// Hint Auto-hide
let hintTimeout;
function showHint() {
    controlsHint.classList.add('visible');
    clearTimeout(hintTimeout);
    hintTimeout = setTimeout(() => {
        controlsHint.classList.remove('visible');
        // Permanently remove from DOM to ensure no accidental show? 
        // Or just trust it won't be called again.
    }, 4000); // 4 seconds
}

// Initial Hint ONLY - Removed calls from onNextPage/onPrevPage
setTimeout(showHint, 1000);

// Traffic Light Hover
const trafficLightZone = document.getElementById('traffic-light-zone');
trafficLightZone.addEventListener('mouseenter', () => {
    ipcRenderer.send('show-traffic-lights');
});

trafficLightZone.addEventListener('mouseleave', () => {
    ipcRenderer.send('hide-traffic-lights');
});
