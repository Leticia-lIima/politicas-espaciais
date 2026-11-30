/**
 * <book-stage> — reusable web component for HTML picture books.
 *
 * Authoring:
 *   <style>book-stage:not(:defined){visibility:hidden}</style>
 *   <book-stage paper-size="A4" orientation="landscape">
 *     <book-page data-cover><h1>The Book</h1></book-page>
 *     <book-page data-label="Chapter 1">...</book-page>
 *     <book-page data-back-cover>The End</book-page>
 *     <audio data-track="bgm" src="bgm.mp3" loop></audio>
 *     <audio data-track="narration" data-page="2" src="page2.mp3"></audio>
 *   </book-stage>
 *   <script src="flipbook_stage.js"></script>
 *
 * Attributes: paper-size (A5/B5/A4/Letter/Square/Landscape16x9/Landscape4x3/
 *   Picture8x10/Picture10x8/Picture10x10/Square250/China16K/custom),
 *   orientation (portrait/landscape), width, height, closed, open-on-mount,
 *   auto-flip, auto-flip-ms, no-rail, no-controls,
 *   print-mode (spread/single), bleed ("Nmm"/"Npx"), crop-marks ("cut"),
 *   gutter ("Nmm"), safe-margin ("Nmm"), show-safe-zone, reading-direction.
 *
 * Paper sizes are stored as authoritative millimetre dimensions; CSS px
 * sizes are derived via 96-DPI conversion (1mm = 3.7795 px), and the
 * print stylesheet emits @page in millimetres so the PDF output is at
 * exact physical trim size for press / publishing.
 *
 * Each <book-page> gets data-page-index="N" (0-based) and
 * data-screen-label="NN Label" assigned automatically.
 *
 * Events: `pagechange` CustomEvent fires on the host with detail
 * { index, previousIndex, total, leftPage, rightPage, reason }
 * where reason ∈ {init|keyboard|click|tap|swipe|api|narration|auto}.
 *
 * postMessage protocol — emits { pageIndexChanged, bookTotal };
 * accepts __book_presenting, __book_preview_mode, __book_rail_visible,
 * __book_goto, __book_play (parent window only).
 */

;(() => {
  if (customElements.get('book-stage')) return

  // PAPER_SIZES store one-page trim dimensions in MILLIMETRES — the
  // authoritative value used by @page in the print stylesheet so the
  // resulting PDF lands at exact physical trim size for print shops.
  // CSS px is derived per-page via PX_PER_MM (96 DPI). The on-screen
  // canvas is 2x wide (a spread) and scaled to fit the viewport.
  const PX_PER_MM = 96 / 25.4  // 3.7795275591 px per mm at 96 DPI
  const PAPER_SIZES = {
    // ISO / ANSI standards
    A5:             { mm_w: 148.0, mm_h: 210.0 },
    B5:             { mm_w: 176.0, mm_h: 250.0 },
    A4:             { mm_w: 210.0, mm_h: 297.0 },
    Letter:         { mm_w: 215.9, mm_h: 279.4 },
    // Non-standard (screen-friendly aspect ratios; not real industry trim sizes)
    Square:         { mm_w: 224.9, mm_h: 224.9 },
    Landscape16x9:  { mm_w: 338.7, mm_h: 190.5 },
    Landscape4x3:   { mm_w: 291.0, mm_h: 218.3 },
    // Picture-book / publishing presets (preferred for print)
    Picture8x10:    { mm_w: 203.2, mm_h: 254.0 },   // 8" x 10" portrait — US standard picture book
    Picture10x8:    { mm_w: 254.0, mm_h: 203.2 },   // 10" x 8" landscape
    Picture10x10:   { mm_w: 254.0, mm_h: 254.0 },   // 10" x 10" large square
    Square250:      { mm_w: 250.0, mm_h: 250.0 },   // European 250mm square
    China16K:       { mm_w: 185.0, mm_h: 260.0 },   // 国标 16 开 picture book
  }
  // No rounding — sub-pixel px keeps `@page` (in mm) and content
  // width (in px) numerically identical, so the PDF media box lands at
  // exact mm dimensions instead of drifting by up to ~0.2 mm per axis.
  const mmToPx = mm => mm * PX_PER_MM

  const FLIP_MS = 900
  const COVER_OPEN_MS = 800
  const OVERLAY_HIDE_MS = 1800
  const TOC_PANEL_WIDTH = 280
  const AUTO_FLIP_DEFAULT_MS = 6000
  const FLIP_EASING = 'cubic-bezier(0.5, 0.0, 0.3, 1.0)'
  const COVER_EASING = 'cubic-bezier(0.4, 0.0, 0.2, 1.0)'

  const pad2 = n => String(n).padStart(2, '0')
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n))
  const prefersReducedMotion = () =>
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches

  // Label precedence: data-label → first heading text → "Page N".
  const getPageLabel = (el, fallbackIndex) => {
    const explicit = el.getAttribute('data-label')
    if (explicit) return explicit
    const h = el.querySelector('h1, h2, h3, [data-title]')
    const t = h && (h.textContent || '').trim().slice(0, 60)
    if (t) return t
    if (el.hasAttribute('data-cover')) return 'Cover'
    if (el.hasAttribute('data-back-cover')) return 'Back cover'
    return `Page ${fallbackIndex + 1}`
  }

  // Resolution order:
  //   (1) Named preset → use its mm dimensions; px is derived.
  //   (2) paper-size="custom" or explicit width/height → CSS px is taken as
  //       authoritative and mm is back-derived (PDF physical size carries up
  //       to 0.13mm rounding drift — fine for screen-only authoring; skill
  //       prompt steers print users to named presets).
  //   `orientation="landscape"` swaps mm + px when the source is portrait.
  const resolvePaper = (sizeAttr, orientationAttr, wAttr, hAttr) => {
    const key = sizeAttr || 'A5'
    const hasCustomDims = (wAttr || hAttr) && (key === 'custom' || !PAPER_SIZES[key])
    let mm_w, mm_h, w, h
    if (hasCustomDims) {
      const preset = PAPER_SIZES[key] || PAPER_SIZES.A5
      w = parseInt(wAttr, 10) || mmToPx(preset.mm_w)
      h = parseInt(hAttr, 10) || mmToPx(preset.mm_h)
      mm_w = w / PX_PER_MM
      mm_h = h / PX_PER_MM
    } else {
      const preset = PAPER_SIZES[key] || PAPER_SIZES.A5
      mm_w = preset.mm_w
      mm_h = preset.mm_h
      w = mmToPx(mm_w)
      h = mmToPx(mm_h)
    }
    if (orientationAttr === 'landscape' && mm_h > mm_w) {
      return { mm_w: mm_h, mm_h: mm_w, w: h, h: w }
    }
    return { mm_w, mm_h, w, h }
  }

  // Resolve flipbook_stage.css via the script's own URL so it works under any base path.
  const _scriptSrc =
    (document.currentScript && document.currentScript.src) ||
    new URL('flipbook_stage2.js', location.href).href
  const STYLESHEET_HREF = new URL('flipbook_stage2.css', _scriptSrc).href

  // Page breaks across shadow-DOM boundaries are unreliable in Chrome's
  // print engine; on beforeprint we clone each <book-page> into a
  // light-DOM .book-stage-print-pages sibling so page-break applies.
  //
  // mode='spread' (default) → one SPREAD per PDF page (paper.w × 2 × paper.h, landscape).
  // mode='single' → one BOOK-PAGE per PDF page (paper.w × paper.h).
  // bleed (mm) outsets each PDF page by bleed on all four edges for press
  //   trim; honoured in BOTH spread and single mode. `.bleed` class on a
  //   page descendant auto-extends into that bleed area.
  // mark='cut': inject 4 corner crop-mark <i> elements at trim corners
  //   (requires bleed > 0).
  // gutter (mm, single-mode only): asymmetric inner-side reduction of the
  //   book-page so content shifts off the spine (binding allowance).
  //   Skipped for cover / back-cover. RTL swaps left/right.
  // safe-margin / show-safe-zone: declares the safe zone (mm) for the
  //   designer; visible-on-screen dashed indicator only when both attrs
  //   set. Print never renders the safe-zone overlay.
  const PRINT_STYLE_ID = 'book-stage-print-style'

  // Build the gutter rules for print-mode="single". Cover/back-cover wraps
  // carry data-skip-gutter and are not affected.
  //
  // `data-side` describes the page's VISUAL position on the spread (NOT
  // the chronological / reading-order position) — _buildPrintLayout
  // already mirrors `data-side` when reading-direction="rtl" so the
  // cover lands on the visual left in RTL books. A visual-left page's
  // spine is always its RIGHT edge, and a visual-right page's spine is
  // always its LEFT edge — regardless of reading direction. So the
  // gutter CSS is identical for LTR and RTL: don't double-swap it here.
  const _gutterRules = (paper, gutter_px, b_px) => {
    if (gutter_px <= 0) return ''
    const innerW = paper.w - gutter_px
    return `
      .book-stage-print-pages > .book-stage-print-page[data-side="left"]:not([data-skip-gutter]) book-page {
        /* spine on the right edge → keep left at the bleed line, shrink width */
        left: ${b_px}px !important; width: ${innerW}px !important;
      }
      .book-stage-print-pages > .book-stage-print-page[data-side="right"]:not([data-skip-gutter]) book-page {
        /* spine on the left edge → shift the page right by gutter, shrink width */
        left: ${b_px + gutter_px}px !important; width: ${innerW}px !important;
      }
    `
  }

  const printStylesheet = (paper, mode, bleedMm, mark, gutterMm, safeMm, showSafe) => {
    const isSingle = mode === 'single'
    // mm is authoritative for @page (PDF physical size); px is derived for
    // existing px-based authored content (background-position, inset etc.).
    const trim_mm_w = isSingle ? paper.mm_w : paper.mm_w * 2
    const trim_mm_h = paper.mm_h
    const b_mm = Math.max(0, bleedMm)
    const page_mm_w = trim_mm_w + 2 * b_mm
    const page_mm_h = trim_mm_h + 2 * b_mm
    const b_px = b_mm * PX_PER_MM
    const trim_px_w = isSingle ? paper.w : paper.w * 2
    const trim_px_h = paper.h
    const page_px_w = trim_px_w + 2 * b_px
    const page_px_h = trim_px_h + 2 * b_px
    const gutter_px = isSingle ? Math.max(0, gutterMm) * PX_PER_MM : 0
    const safe_px = Math.max(0, safeMm) * PX_PER_MM
    return `
    @media print {
      /* mm anchored so the PDF page matches the physical trim size — the
         px values below position px-based authored content within it. */
      @page { size: ${page_mm_w}mm ${page_mm_h}mm; margin: 0; }
      html, body {
        margin: 0 !important;
        padding: 0 !important;
        background: #fff !important;
        /* Host overflow:hidden + height:100% would clip the print container to one PDF page. */
        overflow: visible !important;
        height: auto !important;
        width: auto !important;
      }
      book-stage { display: none !important; }
      .book-stage-print-pages { display: block !important; }
      .book-stage-print-pages,
      .book-stage-print-pages * {
        /* Force CSS background-image to print regardless of the dialog's "Background graphics" toggle. */
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
      }
      .book-stage-print-pages > .book-stage-print-page {
        /* display:block + abs-positioned halves: Chrome's interactive print preview
           drops page-break-after on flex containers — only the first spread prints. */
        position: relative !important;
        display: block !important;
        width: ${page_px_w}px !important;
        height: ${page_px_h}px !important;
        overflow: hidden !important;
        page-break-after: always !important;
        break-after: page !important;
        box-sizing: border-box !important;
        background: #fff !important;
      }
      .book-stage-print-pages > .book-stage-print-page:last-child {
        page-break-after: auto !important;
        break-after: auto !important;
      }
      .book-stage-print-pages .book-stage-print-half {
        position: absolute !important;
        top: ${b_px}px !important;
        width: ${paper.w}px !important;
        height: ${paper.h}px !important;
        box-sizing: border-box !important;
        /* overflow:visible (not hidden) so that .bleed children of book-page
           can extend past the half into the page-level bleed margins on the
           OUTER edges. On the spine side the two halves' .bleed extensions
           overlap harmlessly inside the page wrapper (which still has
           overflow:hidden) — and that's the visual continuity print uses to
           hide the spine cut anyway. */
        overflow: ${b_px > 0 ? "visible" : "hidden"} !important;
      }
      .book-stage-print-pages .book-stage-print-half.left  { left: ${b_px}px !important; }
      .book-stage-print-pages .book-stage-print-half.right { left: ${b_px + paper.w}px !important; }
      .book-stage-print-pages book-page {
        position: absolute !important;
        top: ${b_px}px !important; left: ${b_px}px !important;
        width: ${paper.w}px !important; height: ${paper.h}px !important;
        inset: auto !important;
        display: block !important;
      }
      .book-stage-print-pages .book-stage-print-half book-page {
        /* Halves already position the book-page; reset the absolute offsets above. */
        top: 0 !important; left: 0 !important;
        width: 100% !important; height: 100% !important;
      }
      ${b_px > 0 ? `
      /* .bleed class auto-extends a child into the bleed area for prepress full-bleed art. */
      .book-stage-print-pages book-page .bleed {
        position: absolute !important;
        top: ${-b_px}px !important; left: ${-b_px}px !important;
        width: calc(100% + ${2 * b_px}px) !important;
        height: calc(100% + ${2 * b_px}px) !important;
        inset: auto !important;
      }` : ''}
      ${b_px > 0 && mark === 'cut' ? `
      /* Crop marks: 4 corner L-shapes injected as <i class="crop-mark">.
         Legs extend ~70% of the bleed length from the OUTER page corner
         inward toward the trim corner, leaving a ~30% gap so the cutting
         knife aims between the marks. */
      .book-stage-print-pages i.crop-mark {
        position: absolute !important;
        pointer-events: none !important;
        width: ${b_px}px !important; height: ${b_px}px !important;
        background:
          linear-gradient(#000, #000) top left / 1px ${b_px * 0.7}px no-repeat,
          linear-gradient(#000, #000) top left / ${b_px * 0.7}px 1px no-repeat;
      }
      .book-stage-print-pages i.crop-mark[data-corner="tl"] { top: 0 !important; left: 0 !important; }
      .book-stage-print-pages i.crop-mark[data-corner="tr"] { top: 0 !important; right: 0 !important; transform: scaleX(-1); }
      .book-stage-print-pages i.crop-mark[data-corner="bl"] { bottom: 0 !important; left: 0 !important; transform: scaleY(-1); }
      .book-stage-print-pages i.crop-mark[data-corner="br"] { bottom: 0 !important; right: 0 !important; transform: scale(-1, -1); }
      ` : ''}
      ${_gutterRules(paper, gutter_px, b_px)}
      /* Safe-zone overlay is screen-only — never print. */
      .book-stage-print-pages .safe-zone-overlay { display: none !important; }
    }
    .book-stage-print-pages { display: none; }
    /* Screen-mode safe-zone overlay: dashed inset on every <book-page>,
       light-DOM (the print clone branch also gets it; @media print hides
       it above). Toggled by data-show-safe-zone on the host so unsetting
       the attribute removes the overlay without re-emitting the sheet. */
    ${showSafe && safe_px > 0 ? `
      book-stage[data-show-safe-zone] book-page {
        position: relative;
      }
      book-stage[data-show-safe-zone] book-page::after {
        content: '';
        position: absolute;
        inset: ${safe_px}px;
        outline: 1px dashed rgba(120, 120, 120, 0.45);
        pointer-events: none;
        z-index: 9999;
      }
      @media print {
        book-stage[data-show-safe-zone] book-page::after { display: none; }
      }
    ` : ''}
  `
  }

  if (!customElements.get('book-page')) {
    class BookPage extends HTMLElement {}
    customElements.define('book-page', BookPage)
  }

  class BookStage extends HTMLElement {
    static get observedAttributes() {
      return [
        'paper-size', 'orientation', 'width', 'height',
        'closed', 'auto-flip', 'auto-flip-ms', 'no-rail', 'no-controls',
        'print-mode', 'bleed', 'crop-marks', 'reading-direction',
        'gutter', 'safe-margin', 'show-safe-zone',
      ]
    }

    constructor() {
      super()
      this._shadow = this.attachShadow({ mode: 'open' })
      this._pages = []
      this._current = 0  // SPREAD index, not page index// Zoom relativo ao ajuste automático da tela
      this._zoomFactor = 1
      this._minZoom = 0.5
      this._maxZoom = 3.0
      this._fitScale = 1
      this._isClosed = true
      this._flipping = false
      this._presenting = false
      this._previewMode = false
      this._railVisible = false
      this._tocBuilt = false
      this._audioBgm = null
      this._audioNarration = new Map()  // pageIndex → <audio>
      this._audioInteracted = false
      this._bgmPausedByVisibility = false  // distinguishes our pause from a host pause

      this._idleTimer = null
      this._autoFlipTimer = null
      this._activeSheet = null

      this._onKey = this._onKey.bind(this)
      this._onResize = this._onResize.bind(this)
      this._onMouseMove = this._onMouseMove.bind(this)
      this._onMessage = this._onMessage.bind(this)
      this._onVisibility = this._onVisibility.bind(this)
      this._onTransitionEnd = this._onTransitionEnd.bind(this)
      this._onSlotChange = this._onSlotChange.bind(this)
      this._onDocClick = this._onDocClick.bind(this)
      this._onBeforePrint = this._onBeforePrint.bind(this)
      this._onAfterPrint = this._onAfterPrint.bind(this)
      this._onPrintMq = this._onPrintMq.bind(this)
      this._printContainer = null
      this._printMq = null
    }

    connectedCallback() {
      // data-initializing suppresses canvas transitions so the very first
      // transform (identity → fit-scale) doesn't visibly animate.
      this.setAttribute('data-initializing', '')

      this._buildShadow()
      this._injectPrintStyles()

      this.setAttribute('data-fonts-pending', '')
      const fontsReady = (document.fonts && document.fonts.ready) ? document.fonts.ready : Promise.resolve()
      Promise.race([fontsReady, new Promise(r => setTimeout(r, 2000))]).then(() => {
        this.removeAttribute('data-fonts-pending')
      })

      window.addEventListener('keydown', this._onKey)
      window.addEventListener('resize', this._onResize)
      window.addEventListener('mousemove', this._onMouseMove, { passive: true })
      window.addEventListener('message', this._onMessage)
      document.addEventListener('visibilitychange', this._onVisibility)
      document.addEventListener('click', this._onDocClick, true)
      window.addEventListener('beforeprint', this._onBeforePrint)
      window.addEventListener('afterprint', this._onAfterPrint)
      // matchMedia('print') belt-and-suspenders — beforeprint sometimes
      // doesn't fire under headless printToPDF (Chrome bug 1043466).
      if (typeof window.matchMedia === 'function') {
        this._printMq = window.matchMedia('print')
        if (this._printMq.addEventListener) this._printMq.addEventListener('change', this._onPrintMq)
        else if (this._printMq.addListener) this._printMq.addListener(this._onPrintMq)
      }

      // ResizeObserver catches the case where connectedCallback runs
      // before the host has a stable layout — _refit reads innerWidth/
      // innerHeight and would otherwise see stale values on first paint.
      if (typeof ResizeObserver === 'function') {
        this._resizeObserver = new ResizeObserver(() => this._refit())
        this._resizeObserver.observe(this)
      }

      const slot = this._shadow.querySelector('slot')
      slot.addEventListener('slotchange', this._onSlotChange)
      this._onSlotChange()

      if (this.hasAttribute('open-on-mount')) this._isClosed = false
      this._applyClosedPose()
      this._updateControls()
      this._scheduleIdle()
      

      // Two rAFs: commit initial transform, then drop data-initializing
      // so the next state change animates normally.
      requestAnimationFrame(() => {
        this._refit()
        requestAnimationFrame(() => this.removeAttribute('data-initializing'))
      })
    }

    disconnectedCallback() {
      window.removeEventListener('keydown', this._onKey)
      window.removeEventListener('resize', this._onResize)
      window.removeEventListener('mousemove', this._onMouseMove)
      window.removeEventListener('message', this._onMessage)
      document.removeEventListener('visibilitychange', this._onVisibility)
      document.removeEventListener('click', this._onDocClick, true)
      window.removeEventListener('beforeprint', this._onBeforePrint)
      window.removeEventListener('afterprint', this._onAfterPrint)
      if (this._printMq) {
        if (this._printMq.removeEventListener) {
          this._printMq.removeEventListener('change', this._onPrintMq)
        } else if (this._printMq.removeListener) {
          this._printMq.removeListener(this._onPrintMq)
        }
        this._printMq = null
      }
      this._teardownPrintLayout()
      if (this._resizeObserver) {
        this._resizeObserver.disconnect()
        this._resizeObserver = null
      }
      if (this._idleTimer) clearTimeout(this._idleTimer)
      if (this._autoFlipTimer) clearTimeout(this._autoFlipTimer)
      if (this._poseTransitionTimer) {
        clearTimeout(this._poseTransitionTimer)
        this._poseTransitionTimer = null
      }
      if (this._audioBgm) this._audioBgm.pause()
      this._audioNarration.forEach(a => a.pause())
    }

    attributeChangedCallback(name, _old, _val) {
      if (!this._shadow) return
      if (name === 'paper-size' || name === 'orientation' ||
          name === 'width' || name === 'height') {
        this._applyCanvasSize()
        this._refit()
      } else if (name === 'closed') {
        this._markPoseTransitioning()
        this._isClosed = this.hasAttribute('closed')
        this._refit()
      } else if (name === 'no-rail' || name === 'no-controls') {
        this._updateControls()
      } else if (
        name === 'print-mode' || name === 'bleed' ||
        name === 'crop-marks' || name === 'reading-direction' ||
        name === 'gutter' || name === 'safe-margin' || name === 'show-safe-zone'
      ) {
        // reading-direction currently only swaps PRINT-side left/right
        // (manga / Arabic PDFs export in correct reading order). The
        // on-screen flip animation stays LTR for now — full visual RTL
        // requires mirrored sheet transforms / z-index / static-page
        // anchors and lands in a follow-up.
        if (name === 'show-safe-zone') {
          if (this.hasAttribute('show-safe-zone')) this.setAttribute('data-show-safe-zone', '')
          else this.removeAttribute('data-show-safe-zone')
        }
        this._emitPrintStylesheet()
        // Re-paint crop marks if we're already in print-clone mode.
        if (this._printContainer && (name === 'bleed' || name === 'crop-marks')) {
          this._teardownPrintLayout()
          this._buildPrintLayout()
        }
      }
    }

    _buildShadow() {

      // Shadow-DOM <link> is render-blocking, so the tree paints only after the CSS loads.
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.href = STYLESHEET_HREF
      this._shadow.appendChild(link)

      const stage = document.createElement('div')
      stage.className = 'stage'
      stage.setAttribute('role', 'region')
      stage.setAttribute('aria-label', 'Área de leitura')

      const frame = document.createElement('div')
      frame.className = 'stage-frame'

      const canvas = document.createElement('div')
      canvas.className = 'canvas'

      const staticLeft = document.createElement('div')
      staticLeft.className = 'static-left'

      const staticRight = document.createElement('div')
      staticRight.className = 'static-right'

      const spine = document.createElement('div')
      spine.className = 'spine'

      const sheets = document.createElement('div')
      sheets.className = 'sheets'
      sheets.style.cssText = 'position:absolute;inset:0;transform-style:preserve-3d;'

      canvas.appendChild(staticLeft)
      canvas.appendChild(staticRight)
      canvas.appendChild(spine)
      canvas.appendChild(sheets)

      // Hidden default slot — exists only so slotchange fires on add/remove.
      const slot = document.createElement('slot')
      slot.style.display = 'none'

      frame.appendChild(canvas)
      stage.appendChild(frame)
      this._shadow.appendChild(stage)
      this._shadow.appendChild(slot)

      // TOC button
      const tocBtn = document.createElement('button')
      tocBtn.className = 'toc-button'
      tocBtn.setAttribute('aria-label', 'Table of contents')
      tocBtn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <line x1="3" y1="6" x2="21" y2="6"/>
          <line x1="3" y1="12" x2="21" y2="12"/>
          <line x1="3" y1="18" x2="21" y2="18"/>
        </svg>
      `
      tocBtn.addEventListener('click', () => this._toggleToc())
      this._shadow.appendChild(tocBtn)

      // TOC panel
      const tocPanel = document.createElement('div')
      tocPanel.className = 'toc-panel'
      tocPanel.innerHTML = `
        <div class="toc-header">
          <span>Contents</span>
          <button class="toc-close" aria-label="Close">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
                 stroke="currentColor" stroke-width="2" stroke-linecap="round"
                 stroke-linejoin="round">
              <line x1="18" y1="6" x2="6" y2="18"/>
              <line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>
        <div class="toc-list"></div>
      `
      tocPanel.querySelector('.toc-close')
        .addEventListener('click', () => this._toggleToc(false))
      this._shadow.appendChild(tocPanel)

      // Controls bar
      const controls = document.createElement('div')
      controls.className = 'controls'
      controls.innerHTML = `
        <button class="prev" aria-label="Previous page">‹</button>
        <span class="page-counter">— 1 / 1 —</span>
        <button class="next" aria-label="Next page">›</button>
      `
      controls.querySelector('.prev').addEventListener('click', () => this.prev('click'))
      controls.querySelector('.next').addEventListener('click', () => this.next('click'))
      this._shadow.appendChild(controls)


      // Zoom controls
    const zoomControls = document.createElement('div')
    zoomControls.className = 'zoom-controls'

    zoomControls.innerHTML = `
      <button class="zoom-out" aria-label="Diminuir zoom">−</button>
      <button class="zoom-reset" aria-label="Restaurar zoom">
        <span class="zoom-label">100%</span>
      </button>
      <button class="zoom-in" aria-label="Aumentar zoom">+</button>
    `

    const zoomOut = zoomControls.querySelector('.zoom-out')
    const zoomIn = zoomControls.querySelector('.zoom-in')
    const zoomReset = zoomControls.querySelector('.zoom-reset')

    zoomOut.addEventListener('click', () => this._zoomOut())
    zoomIn.addEventListener('click', () => this._zoomIn())
    zoomReset.addEventListener('click', () => this._resetZoom())

    this._shadow.appendChild(zoomControls)

    this._refs = {
      stage, frame, canvas, staticLeft, staticRight, sheets,
      tocBtn, tocPanel, controls,

      prev: controls.querySelector('.prev'),
      next: controls.querySelector('.next'),
      counter: controls.querySelector('.page-counter'),
      tocList: tocPanel.querySelector('.toc-list'),

      zoomControls,
      zoomIn,
      zoomOut,
      zoomReset,
      zoomLabel: zoomControls.querySelector('.zoom-label'),
    }

      this._applyCanvasSize()
      this._refit()

      // Tap-to-flip zones on the canvas (left half = prev, right = next).
      const tapLeft = document.createElement('div')
      tapLeft.className = 'tap-left'
      tapLeft.style.cssText = 'position:absolute;top:0;bottom:0;left:0;width:50%;z-index:60;cursor:w-resize;'
      tapLeft.addEventListener('click', () => this.prev('tap'))

      const tapRight = document.createElement('div')
      tapRight.className = 'tap-right'
      tapRight.style.cssText = 'position:absolute;top:0;bottom:0;right:0;width:50%;z-index:60;cursor:e-resize;'
      tapRight.addEventListener('click', () => this.next('tap'))

      canvas.appendChild(tapLeft)
      canvas.appendChild(tapRight)
      this._refs.tapLeft = tapLeft
      this._refs.tapRight = tapRight

      // Swipe handling
      let swipeStartX = null
      stage.addEventListener('touchstart', e => {
        swipeStartX = !stage.hasAttribute('tabindex') && e.touches.length === 1
          ? e.touches[0].clientX
          : null
      }, { passive: true })
      stage.addEventListener('touchend', e => {
        if (swipeStartX == null) return
        const endX = (e.changedTouches && e.changedTouches[0].clientX) || swipeStartX
        const dx = endX - swipeStartX
        swipeStartX = null
        if (Math.abs(dx) > 50) {
          // Long swipes don't always synthesize a click — call _markInteracted directly.
          this._markInteracted()
          if (dx < 0) this.next('swipe')
          else this.prev('swipe')
        }
      }, { passive: true })
    }

    _printMode() {
      return this.getAttribute('print-mode') === 'single' ? 'single' : 'spread'
    }

    _isRtl() {
      return this.getAttribute('reading-direction') === 'rtl'
    }

    // Parse an "Nmm" / "Npx" length attribute. Returns the value in MM.
    // (`px` input is divided by PX_PER_MM so all internal print math stays
    // in mm until the CSS-px conversion at the @media boundary.)
    _parseLengthMm(attrName) {
      const raw = (this.getAttribute(attrName) || '').trim()
      if (!raw) return 0
      const m = raw.match(/^([\d.]+)\s*(mm|px)?$/)
      if (!m) return 0
      const v = parseFloat(m[1])
      if (!v || v < 0) return 0
      return (m[2] === 'px') ? v / PX_PER_MM : v
    }

    _printBleed() { return this._parseLengthMm('bleed') }
    _printGutter() { return this._parseLengthMm('gutter') }
    _safeMargin() { return this._parseLengthMm('safe-margin') }

    _printMark() {
      return this.getAttribute('crop-marks') === 'cut' ? 'cut' : ''
    }

    _emitPrintStylesheet() {
      const el = document.getElementById(PRINT_STYLE_ID)
      if (!el) return
      el.textContent = printStylesheet(
        this._paper(), this._printMode(), this._printBleed(), this._printMark(),
        this._printGutter(), this._safeMargin(),
        this.hasAttribute('show-safe-zone'),
      )
    }

    _injectPrintStyles() {
      if (document.getElementById(PRINT_STYLE_ID)) return
      const style = document.createElement('style')
      style.id = PRINT_STYLE_ID
      style.textContent = printStylesheet(
        this._paper(), this._printMode(), this._printBleed(), this._printMark(),
        this._printGutter(), this._safeMargin(),
        this.hasAttribute('show-safe-zone'),
      )
      document.head.appendChild(style)
      if (this.hasAttribute('show-safe-zone')) this.setAttribute('data-show-safe-zone', '')
    }

    _onBeforePrint() { this._buildPrintLayout() }
    _onAfterPrint() { this._teardownPrintLayout() }
    _onPrintMq(e) {
      if (e.matches) this._buildPrintLayout()
      else this._teardownPrintLayout()
    }

    // Print layout. mode='spread' (default): one SPREAD per PDF page
    // (paper.w × 2 × paper.h, landscape) — cover on the right half.
    // mode='single': one BOOK-PAGE per PDF page (paper.w × paper.h) —
    // suits print shops / magazine workflows that want each page on its own sheet.
    //
    // Crop marks (when bleed > 0 + crop-marks="cut"): injects 4 `<i>`
    // elements per wrap. The corner sentinel attribute `data-stage` lets
    // us scrub them on re-paint without affecting authored content.
    //
    // data-side ("left"/"right") tags each single-mode wrap so the print
    // stylesheet can apply asymmetric gutter padding. Cover / back-cover
    // wraps additionally carry data-skip-gutter so they stay centred.
    _buildPrintLayout() {
      if (this._printContainer || !this.parentNode) return
      const mode = this._printMode()
      const container = document.createElement('div')
      container.className = 'book-stage-print-pages'
      const cloneOf = page => {
        const c = page.cloneNode(true)
        c.removeAttribute('slot')
        c.removeAttribute('data-page-index')
        return c
      }
      const wantMarks = this._printBleed() > 0 && this._printMark() === 'cut'
      const injectCropMarks = wrap => {
        if (!wantMarks) return
        ;['tl', 'tr', 'bl', 'br'].forEach(corner => {
          const mk = document.createElement('i')
          mk.className = 'crop-mark'
          mk.setAttribute('data-corner', corner)
          mk.setAttribute('data-stage', 'cropmark')
          wrap.appendChild(mk)
        })
      }
      // The print stylesheet's `!important` rules size each wrap from
      // (paper, mode, bleed) — no inline width/height needed here.
      const isRtl = this._isRtl()
      if (mode === 'single') {
        // Western convention: cover = page 1 (recto / right), then
        // verso (left), recto (right), … alternating. Back-cover ends
        // on whichever side count works out to; we still mark it
        // skip-gutter because the spine concept doesn't apply.
        let sideIdx = 0
        this._pages.forEach(page => {
          const wrap = document.createElement('div')
          wrap.className = 'book-stage-print-page'
          let side = (sideIdx % 2 === 0) ? 'right' : 'left'
          if (isRtl) side = (side === 'right') ? 'left' : 'right'
          wrap.setAttribute('data-side', side)
          if (page.hasAttribute('data-cover') || page.hasAttribute('data-back-cover')) {
            wrap.setAttribute('data-skip-gutter', '')
          }
          wrap.appendChild(cloneOf(page))
          injectCropMarks(wrap)
          container.appendChild(wrap)
          sideIdx++
        })
      } else {
        const total = this._totalSpreads()
        for (let i = 0; i < total; i++) {
          const leftIdx = 2 * i - 1
          const rightIdx = 2 * i
          let leftPage = leftIdx >= 0 ? this._pages[leftIdx] || null : null
          let rightPage = this._pages[rightIdx] || null
          if (isRtl) [leftPage, rightPage] = [rightPage, leftPage]
          if (!leftPage && !rightPage) continue
          const wrap = document.createElement('div')
          wrap.className = 'book-stage-print-page'
          const leftHalf = document.createElement('div')
          leftHalf.className = 'book-stage-print-half left'
          if (leftPage) leftHalf.appendChild(cloneOf(leftPage))
          wrap.appendChild(leftHalf)
          const rightHalf = document.createElement('div')
          rightHalf.className = 'book-stage-print-half right'
          if (rightPage) rightHalf.appendChild(cloneOf(rightPage))
          wrap.appendChild(rightHalf)
          injectCropMarks(wrap)
          container.appendChild(wrap)
        }
      }
      this.parentNode.insertBefore(container, this.nextSibling)
      this._printContainer = container
    }

    _teardownPrintLayout() {
      if (this._printContainer && this._printContainer.parentNode) {
        this._printContainer.parentNode.removeChild(this._printContainer)
      }
      this._printContainer = null
    }

    _paper() {
      return resolvePaper(
        this.getAttribute('paper-size'),
        this.getAttribute('orientation'),
        this.getAttribute('width'),
        this.getAttribute('height'),
      )
    }

    _applyCanvasSize() {
      if (!this._refs) return
      const paper = this._paper()
      this._refs.canvas.style.width = (paper.w * 2) + 'px'
      this._refs.canvas.style.height = paper.h + 'px'
      // Host CSS custom properties — read by the shadow print CSS.
      this.style.setProperty('--paper-w', paper.w + 'px')
      this.style.setProperty('--paper-h', paper.h + 'px')
      this._emitPrintStylesheet()
    }

    _refit() {
      if (!this._refs) return

      const paper = this._paper()
      const availW = Math.max(1, window.innerWidth - 48)
      const availH = Math.max(1, window.innerHeight - 120)

      // Fechado mostra só a capa (1 página); aberto mostra a dupla (2 páginas).
      const widthPages = this._isClosed ? 1 : 2

      this._fitScale = Math.min(
        availW / (paper.w * widthPages),
        availH / paper.h,
        1.2
      )

      this._applyZoom()
    }

    _setZoom(value) {
      // Arredonda para evitar erros de ponto flutuante (0.1 + 0.2 = 0.30000000000000004)
      this._zoomFactor = Math.round(clamp(value, this._minZoom, this._maxZoom) * 100) / 100
      this._applyZoom()
    }

    _zoomIn()    { this._setZoom(this._zoomFactor + 0.1) }
    _zoomOut()   { this._setZoom(this._zoomFactor - 0.1) }
    _resetZoom() { this._setZoom(1) }

    _applyZoom() {
      if (!this._refs) return

      const { stage, frame, canvas } = this._refs
      const centerX = (stage.scrollLeft + stage.clientWidth / 2) / Math.max(1, stage.scrollWidth)
      const centerY = (stage.scrollTop + stage.clientHeight / 2) / Math.max(1, stage.scrollHeight)
      const paper = this._paper()
      // Escala final = ajuste automático × zoom escolhido.
      const scale = this._fitScale * this._zoomFactor

      frame.style.width = `${paper.w * (this._isClosed ? 1 : 2) * scale}px`
      frame.style.height = `${paper.h * scale}px`
      canvas.dataset.scale = String(scale)
      canvas.style.setProperty('--book-scale', String(scale))

      this._applyClosedPose()

      const { clientWidth, clientHeight, scrollWidth, scrollHeight } = stage
      if (scrollWidth > clientWidth || scrollHeight > clientHeight) stage.tabIndex = 0
      else stage.removeAttribute('tabindex')
      stage.scrollLeft = centerX * scrollWidth - clientWidth / 2
      stage.scrollTop = centerY * scrollHeight - clientHeight / 2
      this._updateZoomControls()
    }

    _updateZoomControls() {
      if (!this._refs || !this._refs.zoomLabel) return

      this._refs.zoomLabel.textContent = `${Math.round(this._zoomFactor * 100)}%`

      if (this._refs.zoomIn) {
        this._refs.zoomIn.disabled = this._zoomFactor >= this._maxZoom
      }
      if (this._refs.zoomOut) {
        this._refs.zoomOut.disabled = this._zoomFactor <= this._minZoom
      }
    }

    
    // Marks the canvas for a one-shot transform transition that matches the
    // cover-open opacity fade. Set before toggling _isClosed; the CSS rule
    // `.canvas[data-pose-transitioning]` adds `transition: transform 800ms`.
    // Skipped during data-initializing (initial mount must be instant).
    _markPoseTransitioning() {
      if (!this._refs) return
      if (this.hasAttribute('data-initializing')) return
      this._refs.canvas.setAttribute('data-pose-transitioning', '')
      if (this._poseTransitionTimer) clearTimeout(this._poseTransitionTimer)
      this._poseTransitionTimer = setTimeout(() => {
        if (this._refs) this._refs.canvas.removeAttribute('data-pose-transitioning')
        this._poseTransitionTimer = null
      }, COVER_OPEN_MS + 50)
    }

    _onSlotChange() {
      if (this._flipping || this._activeSheet) {
        this._flipping = false
        this._activeSheet = null
      }

      // Expand any <book-spread> shorthand into two <book-page> siblings.
      // Runs before the page scan; the DOM mutation triggers another
      // slotchange, but the second pass finds no <book-spread> and exits.
      this._expandBookSpreads()

      // Read from light DOM directly — assignedElements() on the default
      // slot returns empty once we've assigned slot="page-N" below.
      const lightChildren = Array.from(this.children)
      const pages = lightChildren.filter(el => el.tagName.toLowerCase() === 'book-page')

      this._pages = pages
      pages.forEach((p, i) => {
        p.setAttribute('data-page-index', i)
        p.setAttribute('data-screen-label', `${pad2(i + 1)} ${getPageLabel(p, i)}`)
        p.setAttribute('slot', `page-${i}`)
      })

      this._scanAudio(lightChildren)
      this._preloadPageImages()
      this._buildSheets()
      // Clamp in case author trimmed pages while we were past the new end.
      this._current = clamp(this._current, 0, this._totalSpreads() - 1)
      this._applyState()
      this._tocBuilt = false
    }

    // <book-spread src="…"> shorthand: expand into TWO <book-page>
    // siblings each rendering one half of the spread-spanning image
    // via background-size: 200% 100% + background-position. Any
    // children of <book-spread> are moved into the RIGHT page so
    // captions / overlays naturally sit on the right side; authors who
    // want left-side overlays can use the 2-book-page form directly.
    _expandBookSpreads() {
      const spreads = Array.from(this.children).filter(
        el => el.tagName.toLowerCase() === 'book-spread',
      )
      if (!spreads.length) return
      // Spread-spanning images on landscape paper get visibly stretched —
      // the spread display slot is ~2.67:1 (Landscape4x3) or ~3.5:1
      // (Landscape16x9) while image_generation aspect_ratio enum tops out
      // at 16:9 (1.78:1). Authors should use two consecutive full-bleed
      // <book-page> elements instead.
      //
      // Detection MUST use the resolved mm dimensions (not the paper-size
      // string), otherwise we miss portrait presets rotated via
      // `orientation="landscape"` and custom width/height pairs whose
      // numeric values are landscape — both produce the same stretching.
      const paper = this._paper()
      if (paper.mm_w > paper.mm_h) {
        const sizeKey = this.getAttribute('paper-size') || 'custom'
        const orient = this.getAttribute('orientation') || ''
        console.warn(
          `[book-stage] <book-spread> on landscape paper ` +
          `(paper-size="${sizeKey}"${orient ? ` orientation="${orient}"` : ''}, ` +
          `${paper.mm_w}x${paper.mm_h}mm) will be stretched horizontally — ` +
          'the printable spread aspect is wider than any image_generation ' +
          'aspect_ratio enum value. Use two consecutive <book-page> with ' +
          'linked imagery instead.',
        )
      }
      const makeHalf = (src, side) => {
        const el = document.createElement('div')
        el.className = 'spread-half spread-half-' + side
        el.style.position = 'absolute'
        el.style.inset = '0'
        el.style.backgroundSize = '200% 100%'
        el.style.backgroundRepeat = 'no-repeat'
        el.style.backgroundPosition = (side === 'left' ? '0%' : '100%') + ' center'
        // Setting .backgroundImage as a JS property goes through CSSOM
        // which escapes the URL safely — string-templating url(...) into
        // a CSS string would need manual escaping of both \ and ' / ".
        if (src) el.style.backgroundImage = `url(${JSON.stringify(src)})`
        return el
      }
      spreads.forEach(spread => {
        const src = spread.getAttribute('src') || ''
        const label = spread.getAttribute('data-label') || ''
        const leftPage = document.createElement('book-page')
        leftPage.setAttribute('data-from-spread', 'left')
        if (label) leftPage.setAttribute('data-label', label)
        leftPage.appendChild(makeHalf(src, 'left'))

        const rightPage = document.createElement('book-page')
        rightPage.setAttribute('data-from-spread', 'right')
        rightPage.appendChild(makeHalf(src, 'right'))
        while (spread.firstChild) rightPage.appendChild(spread.firstChild)

        spread.replaceWith(leftPage, rightPage)
      })
    }

    // Fire `new Image()` for every <img src> and inline background-image
    // URL so the browser fills its HTTP cache before the first print —
    // otherwise offscreen pages with un-fetched URLs print blank.
    _preloadPageImages() {
      const urls = new Set()
      this._pages.forEach(page => {
        page.querySelectorAll('img[src]').forEach(img => {
          const s = img.getAttribute('src')
          if (s) urls.add(s)
        })
        const all = [page, ...page.querySelectorAll('*')]
        all.forEach(el => {
          const inline = el.getAttribute && el.getAttribute('style')
          // Match BOTH `background-image: url(...)` and the `background: url(...)`
          // shorthand; both are common in author HTML (prepress full-bleed art often uses
          // `background: url(...) center/cover`).
          if (!inline || !/\bbackground(-image)?\s*:[^;]*url\(/i.test(inline)) return
          const re = /url\(\s*["']?([^)"']+)["']?\s*\)/gi
          let m
          while ((m = re.exec(inline)) !== null) {
            if (m[1]) urls.add(m[1])
          }
        })
      })
      urls.forEach(u => {
        const img = new Image()
        img.src = u  // discard the Image — the HTTP cache entry is the goal
      })
    }

    _scanAudio(assigned) {
      this._audioBgm = null
      this._audioNarration.clear()
      assigned.forEach(el => {
        if (el.tagName.toLowerCase() !== 'audio') return
        const track = el.getAttribute('data-track')
        if (track === 'bgm') {
          this._audioBgm = el
          el.loop = true
          el.preload = 'auto'
        } else if (track === 'narration') {
          const pageIdx = parseInt(el.getAttribute('data-page'), 10)
          if (!isNaN(pageIdx)) {
            // data-page is 1-based authoring → 0-based internal. onended is set in _handleNarration.
            this._audioNarration.set(pageIdx - 1, el)
            el.preload = 'auto'
          }
        }
      })
    }

    _buildSheets() {
      const sheetsContainer = this._refs.sheets
      sheetsContainer.innerHTML = ''

      // Sheet i: page (2i) on FRONT (right-side unflipped) + page (2i+1) on BACK
      // (left-side flipped). N pages → ceil(N/2) sheets. Named <slot name="page-N">
      // projects the light-DOM page into the matching face.
      const n = this._pages.length
      if (n === 0) return

      const sheetCount = Math.ceil(n / 2)
      for (let i = 0; i < sheetCount; i++) {
        const frontIdx = i * 2
        const backIdx = i * 2 + 1

        const sheet = document.createElement('div')
        sheet.className = 'sheet'
        sheet.dataset.sheetIndex = i

        const front = document.createElement('div')
        front.className = 'face front'
        const frontWrap = document.createElement('div')
        frontWrap.className = 'page-wrap'
        const frontSlot = document.createElement('slot')
        frontSlot.name = `page-${frontIdx}`
        frontWrap.appendChild(frontSlot)
        front.appendChild(frontWrap)

        const back = document.createElement('div')
        back.className = 'face back'
        const backWrap = document.createElement('div')
        backWrap.className = 'page-wrap'
        if (backIdx < n) {
          const backSlot = document.createElement('slot')
          backSlot.name = `page-${backIdx}`
          backWrap.appendChild(backSlot)
        } else {
          // Odd page count — last sheet's back has no page; print CSS hides it.
          back.classList.add('face-empty')
        }
        back.appendChild(backWrap)

        sheet.appendChild(front)
        sheet.appendChild(back)
        sheet.addEventListener('transitionend', this._onTransitionEnd)
        sheetsContainer.appendChild(sheet)
      }
    }

    _totalSpreads() {
      const n = this._pages.length
      return n === 0 ? 1 : Math.floor(n / 2) + 1
    }

    _applyState() {
      if (!this._refs) return
      const sheets = this._refs.sheets.querySelectorAll('.sheet')
      sheets.forEach((sheet, i) => {
        // i < current → flipped (on the left); i >= current → unflipped (on the right stack).
        if (i < this._current) sheet.classList.add('flipped')
        else sheet.classList.remove('flipped')
        sheet.style.zIndex = i < this._current ? 100 + i : 100 + (sheets.length - i)
        // Off-screen pages skip paint via content-visibility (data-offscreen attr).
        const isAdjacent = Math.abs(i - this._current) <= 1 || Math.abs(i - (this._current - 1)) <= 1
        const front = sheet.querySelector('.face.front .page-wrap')
        const back = sheet.querySelector('.face.back .page-wrap')
        if (front) front.toggleAttribute('data-offscreen', !isAdjacent)
        if (back) back.toggleAttribute('data-offscreen', !isAdjacent)
      })
      this._updateControls()
      this._updateTocActive()
      this._handleNarration()
      this._scheduleAutoFlip()
      this._postPageChange()
    }

    _applyClosedPose() {
      if (!this._refs) return
      const scale = parseFloat(this._refs.canvas.dataset.scale || '1')
      // CRITICAL: keep rotateY(0.001deg) in BOTH closed + open transforms.
      // Without it Chrome's compositor decomposes the canvas to a 2D matrix
      // and rotated descendant .sheet faces stop painting backgrounds at
      // viewports >= 1728px wide (bisected: 1284 ✓ / 1728 ✗ / 1920 ✗✗).
      if (this._isClosed) {
        this._refs.canvas.dataset.closed = ''
        this._refs.canvas.style.transform =
          `rotateY(0.001deg) scale(${scale}) translateX(-${this._paper().w / 2}px)`
      } else {
        delete this._refs.canvas.dataset.closed
        this._refs.canvas.style.transform = `rotateY(0.001deg) scale(${scale})`
      }
    }

    next(reason = 'api') {
      if (this._flipping) return
      const total = this._totalSpreads()
      if (this._isClosed) {
        this._markPoseTransitioning()
        this._isClosed = false
        this._flipping = true
        this._refit()
        let settled = false
        const startFlip = () => {
          if (settled) return
          settled = true
          this._flipping = false
          if (this._current < this._totalSpreads() - 1) this._performFlip(this._current, reason)
        }
        if (prefersReducedMotion()) {
          startFlip()
        } else {
          this._refs.canvas.addEventListener('transitionend', startFlip, { once: true })
          // Watchdog: in case the transition never fires.
          setTimeout(() => {
            if (!settled && this._flipping && !this._activeSheet) startFlip()
          }, COVER_OPEN_MS + 100)
        }
        return
      }
      if (this._current >= total - 1) return
      this._performFlip(this._current, reason)
    }

    prev(reason = 'api') {
      if (this._flipping) return
      if (this._current <= 0) return
      this._performFlip(this._current - 1, reason, /*direction=*/-1)
    }

    goto(index, reason = 'api') {
      if (this._flipping) return
      const total = this._totalSpreads()
      const target = clamp(index | 0, 0, total - 1)
      if (target === this._current) return
      // Adjacent → animate (one flip); non-adjacent → snap (animating 5+ flips would be ugly).
      if (Math.abs(target - this._current) === 1 && !prefersReducedMotion()) {
        if (target > this._current) this.next(reason)
        else this.prev(reason)
        return
      }
      if (this._isClosed && target > 0) {
        // Closed → open state change needs _refit (scale recomputes with
        // widthPages=2) and the smooth canvas-zoom transition.
        this._markPoseTransitioning()
        this._isClosed = false
      }
      this._current = target
      this._snapStateChange(() => {
        this._refit()
        this._applyState()
      })
    }

    open(reason = 'api') {
      if (!this._isClosed) return
      this._markPoseTransitioning()
      this._isClosed = false
      this._refit()
      this.dispatchEvent(new CustomEvent('bookopen', {
        bubbles: true, composed: true, detail: { reason },
      }))
    }

    close() {
      if (this._isClosed) return
      // Intentional asymmetry: _snapStateChange suppresses .sheet transitions
      // (returning from spread-N straight to cover, no page-flip animation),
      // but .canvas[data-pose-transitioning] is NOT in the data-snapping
      // override → canvas transform DOES animate. Result: sheets snap, cover
      // smoothly zooms from spread-scale up to cover-scale over 800ms.
      this._markPoseTransitioning()
      this._isClosed = true
      this._current = 0
      this._snapStateChange(() => {
        this._refit()
        this._applyState()
      })
    }

    _snapStateChange(mutate) {
      this.setAttribute('data-snapping', '')
      try { mutate() } finally {
        // Two rAFs: first commits the .flipped change, second removes
        // the suppression so subsequent nav animates.
        requestAnimationFrame(() => requestAnimationFrame(() => {
          this.removeAttribute('data-snapping')
        }))
      }
    }

    _performFlip(sheetIndex, reason, direction = 1) {
      const sheets = this._refs.sheets.querySelectorAll('.sheet')
      const sheet = sheets[sheetIndex]
      if (!sheet) return

      // Quiet narration before _current changes: the chain we set in
      // _handleNarration closes over the CURRENT spread's right page,
      // so an audio ending during the flip would start the OLD right.
      this._audioNarration.forEach(audio => {
        audio.onended = null
        if (!audio.paused) audio.pause()
      })

      this._flipping = true
      this._activeSheet = sheet
      sheet.classList.add('flipping')
      if (direction === 1) sheet.classList.add('flipped')
      else sheet.classList.remove('flipped')

      this._current = clamp(this._current + direction, 0, this._totalSpreads() - 1)
      this._updateControls()
      this._postPageChange(reason)

      if (prefersReducedMotion()) {
        sheet.classList.remove('flipping')
        this._activeSheet = null
        this._flipping = false
        this._applyState()
        return
      }

      // Watchdog: data-tab-hidden disables CSS transitions, so
      // transitionend may never fire — clear state ourselves.
      setTimeout(() => {
        if (this._activeSheet === sheet) {
          sheet.classList.remove('flipping')
          this._activeSheet = null
          this._flipping = false
          this._applyState()
        }
      }, FLIP_MS + 100)
    }

    _onTransitionEnd(e) {
      if (e.propertyName !== 'transform') return
      const sheet = e.currentTarget
      if (sheet !== this._activeSheet) return
      sheet.classList.remove('flipping')
      this._activeSheet = null
      this._flipping = false
      this._applyState()
    }

    /* ----------------------------- TOC ----------------------------- */

    _toggleToc(force) {
      const panel = this._refs.tocPanel
      const open = (typeof force === 'boolean') ? force : !panel.hasAttribute('data-open')
      if (open) {
        if (!this._tocBuilt) this._buildToc()
        panel.setAttribute('data-open', '')
        this._railVisible = true
      } else {
        panel.removeAttribute('data-open')
        this._railVisible = false
      }
    }

    _buildToc() {
      const list = this._refs.tocList
      list.innerHTML = ''
      this._pages.forEach((page, i) => {
        const item = document.createElement('button')
        item.className = 'toc-item'
        item.dataset.pageIndex = i
        item.tabIndex = 0

        const num = document.createElement('span')
        num.className = 'toc-num'
        num.textContent = pad2(i + 1)

        const thumb = document.createElement('span')
        thumb.className = 'toc-thumb'
        // Lazy thumb: clone the first <img> in the page; else show its number.
        const img = page.querySelector('img')
        if (img && img.src) {
          const clone = document.createElement('img')
          clone.src = img.src
          clone.alt = ''
          clone.loading = 'lazy'
          thumb.appendChild(clone)
        } else {
          thumb.textContent = (i + 1)
        }

        const label = document.createElement('span')
        label.className = 'toc-label'
        label.textContent = getPageLabel(page, i)

        item.appendChild(num)
        item.appendChild(thumb)
        item.appendChild(label)
        item.addEventListener('click', () => {
          const targetSpread = i === 0 ? 0 : Math.floor((i + 1) / 2)
          this.goto(targetSpread, 'click')
          this._toggleToc(false)
        })
        list.appendChild(item)
      })
      this._tocBuilt = true
      this._updateTocActive()
    }

    _updateTocActive() {
      if (!this._tocBuilt) return
      const leftIdx = 2 * this._current - 1
      const rightIdx = 2 * this._current
      const list = this._refs.tocList
      list.querySelectorAll('.toc-item').forEach(item => {
        const idx = parseInt(item.dataset.pageIndex, 10)
        if (idx === leftIdx || idx === rightIdx) {
          item.setAttribute('data-active', '')
        } else {
          item.removeAttribute('data-active')
        }
      })
    }

    /* ----------------------------- Audio ----------------------------- */

    // Spread reading order: left → right → optional auto-flip.
    // Pauses + nulls onended on EVERY narration first so a re-entry
    // on the same spread can't leave the right mid-chain while left restarts.
    _handleNarration() {
      const leftIdx = 2 * this._current - 1
      const rightIdx = 2 * this._current
      this._audioNarration.forEach(audio => {
        if (!audio.paused) audio.pause()
        audio.onended = null
        try { audio.currentTime = 0 } catch (_e) {}
      })
      if (!this._audioInteracted) return
      const left = this._audioNarration.get(leftIdx)
      const right = this._audioNarration.get(rightIdx)
      // Silent spread → no chain to run; _scheduleAutoFlip's timer-based
      // path handles auto-advance (otherwise calling autoFlip here would
      // fire synchronously and bypass the auto-flip-ms delay).
      if (!left && !right) return
      const autoFlip = () => {
        if (this.hasAttribute('auto-flip')) this.next('narration')
      }
      // play() can reject (autoplay policy, decode error). When it does
      // the audio never fires 'ended', so the chain handler (playRight
      // or autoFlip) must run from the catch path or the right track /
      // narration-driven auto-flip is silently skipped.
      const playRight = () => {
        if (!right) { autoFlip(); return }
        right.onended = autoFlip
        try { right.currentTime = 0 } catch (_e) {}
        const p = right.play()
        if (p && typeof p.catch === 'function') {
          p.catch(() => { right.onended = null; autoFlip() })
        }
      }
      if (left) {
        left.onended = playRight
        try { left.currentTime = 0 } catch (_e) {}
        const p = left.play()
        if (p && typeof p.catch === 'function') {
          p.catch(() => { left.onended = null; playRight() })
        }
      } else {
        playRight()
      }
    }

    _startBgmIfReady() {
      if (!this._audioBgm || !this._audioInteracted) return
      if (this._audioBgm.paused) {
        const p = this._audioBgm.play()
        if (p && typeof p.catch === 'function') p.catch(() => {})
      }
    }

    _markInteracted() {
      if (this._audioInteracted) return
      this._audioInteracted = true
      this._startBgmIfReady()
      this._handleNarration()
    }

    _scheduleAutoFlip() {
      if (this._autoFlipTimer) {
        clearTimeout(this._autoFlipTimer)
        this._autoFlipTimer = null
      }
      if (!this.hasAttribute('auto-flip')) return
      const leftIdx = 2 * this._current - 1
      const rightIdx = 2 * this._current
      if (
        this._audioNarration.has(leftIdx) ||
        this._audioNarration.has(rightIdx)
      ) return
      const ms = parseInt(this.getAttribute('auto-flip-ms'), 10) || AUTO_FLIP_DEFAULT_MS
      this._autoFlipTimer = setTimeout(() => {
        this.next('auto')
      }, ms)
    }

    _updateControls() {
      if (!this._refs) return
      const total = this._totalSpreads()
      this._refs.counter.textContent = `— ${this._current + 1} / ${total} —`
      this._refs.prev.disabled = this._current <= 0
      // Keep > enabled while closed — that click is the cover-open trigger.
      this._refs.next.disabled = !this._isClosed && this._current >= total - 1

      const hideControls =
        this.hasAttribute('no-controls') ||
        this._presenting ||
        this._previewMode
      this._refs.controls.hidden = hideControls
      const hideRail =
        this.hasAttribute('no-rail') ||
        this._presenting ||
        this._previewMode
      this._refs.tocBtn.style.display = hideRail ? 'none' : ''
    }

    _scheduleIdle() {
      if (this._idleTimer) clearTimeout(this._idleTimer)
      if (!this._refs) return
      this._refs.controls.removeAttribute('data-idle')
      this._idleTimer = setTimeout(() => {
        if (this._refs) this._refs.controls.setAttribute('data-idle', '')
      }, OVERLAY_HIDE_MS)
    }

    _onMouseMove() {
      this._scheduleIdle()
    }

    _onResize() {
      this._refit()
    }

    _onVisibility() {
      if (document.visibilityState === 'hidden') {
        this.setAttribute('data-tab-hidden', '')
        if (this._audioBgm && !this._audioBgm.paused) {
          this._audioBgm.pause()
          this._bgmPausedByVisibility = true
        }
        this._audioNarration.forEach(a => a.pause())
      } else {
        this.removeAttribute('data-tab-hidden')
        // Re-run _refit() ourselves; don't rely on the browser's tab-activation deferred layout.
        this._refit()
        if (
          this._bgmPausedByVisibility &&
          this._audioBgm &&
          this._audioInteracted
        ) {
          this._startBgmIfReady()
          this._bgmPausedByVisibility = false
        }
        this._handleNarration()
      }
    }

    _onDocClick(e) {
      this._markInteracted()
      if (!this._railVisible || !this._refs) return
      const path = (typeof e.composedPath === 'function') ? e.composedPath() : []
      const insidePanel = path.includes(this._refs.tocPanel)
      const onButton = path.includes(this._refs.tocBtn)
      // Skip button clicks — its own handler toggles; don't double-toggle.
      if (!insidePanel && !onButton) this._toggleToc(false)
    }

    _onKey(e) {
      if (this._presenting && e.key === 'Escape') return
      const stage = this._refs?.stage
      if (stage?.tabIndex === 0 && e.composedPath()[0] === stage &&
          /^(Arrow(Up|Down|Left|Right)|Page(Up|Down)|Home|End| )$/.test(e.key)) return
      const tgt = e.target
      if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable)) return
      this._markInteracted()
      if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
        e.preventDefault()
        this.next('keyboard')
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault()
        this.prev('keyboard')
      } else if (e.key === 'Home') {
        e.preventDefault()
        this.goto(0, 'keyboard')
      } else if (e.key === 'End') {
        e.preventDefault()
        this.goto(this._totalSpreads() - 1, 'keyboard')
      } else if (/^[0-9]$/.test(e.key)) {
        // Digit jumps to spread N (0 = cover); clamped to the book's range.
        const target = clamp(parseInt(e.key, 10), 0, this._totalSpreads() - 1)
        e.preventDefault()
        this.goto(target, 'keyboard')
      } else if (e.key === 't' || e.key === 'T') {
        e.preventDefault()
        this._toggleToc()
      } else if (e.key === 'Escape') {
        if (this._railVisible) {
          e.preventDefault()
          this._toggleToc(false)
        }
      }
    }

    _postPageChange(reason = 'init') {
      const total = this._totalSpreads()
      if (this._lastPosted === this._current && this._lastPostedTotal === total) return
      // Spread N: page (2N-1) on left, page (2N) on right.
      const leftIdx = 2 * this._current - 1
      const rightIdx = 2 * this._current
      const detail = {
        index: this._current,
        previousIndex: this._lastPosted == null ? -1 : this._lastPosted,
        total,
        leftPage: leftIdx >= 0 ? this._pages[leftIdx] || null : null,
        rightPage: this._pages[rightIdx] || null,
        reason,
      }
      this._lastPosted = this._current
      this._lastPostedTotal = total
      this.dispatchEvent(new CustomEvent('pagechange', { bubbles: true, composed: true, detail }))
      try {
        window.postMessage({ pageIndexChanged: this._current, bookTotal: total }, '*')
      } catch (_e) { /* cross-origin parent */ }
    }

    // Parent only — at top level window.parent === window, so top-level
    // pages still receive their own postMessage. When iframed, in-page
    // scripts must not be able to drive the book.
    _onMessage(e) {
      if (e.source !== window.parent) return
      const d = e.data
      if (!d || typeof d !== 'object') return
      if (typeof d.__book_presenting === 'boolean') {
        this._presenting = d.__book_presenting
        this._updateControls()
      }
      if (typeof d.__book_preview_mode === 'boolean') {
        this._previewMode = d.__book_preview_mode
        this._updateControls()
      }
      if (d.type === '__book_rail_visible' && typeof d.on === 'boolean') this._toggleToc(d.on)
      if (d.type === '__book_goto' && typeof d.index === 'number') this.goto(d.index, 'api')
      if (d.type === '__book_play') {
        this._markInteracted()
        if (d.value === false && this._audioBgm) {
          this._audioBgm.pause()
          // Explicit host pause must NOT resume on the next tab-back.
          this._bgmPausedByVisibility = false
        }
      }
    }
  }

  customElements.define('book-stage', BookStage)
})()
