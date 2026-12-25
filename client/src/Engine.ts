import { Widget } from "./Widget";
import type { WSManager } from "./WSManager";
import { APP_CONFIG, UI_COLORS, WIDGET_LAYOUT } from "./constants";
import { getTheme } from "./theme";

export class Engine {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private widgets: Widget[] = [];
  private dpr: number = 1;
  private gridPattern: CanvasPattern | null = null;
  private lastThemeName: string = "";

  // Camera State
  private cameraX = 0;
  private cameraY = 0;
  private cameraZoom = 1;
  private isPanning = false;

  // Multi-touch Zoom State
  private activePointers = new Map<number, PointerEvent>();
  private lastPinchDistance: number | null = null;

  // Interactivity State
  private activeWidget: Widget | null = null;
  private resizeEdge: string | null = null;
  private dragStartBounds = { x: 0, y: 0, w: 0, h: 0 };
  private isDragging = false;
  private isScrollingBody = false;
  private scrollStartY = 0;
  private scrollSamples: { y: number; t: number }[] = [];
  private scrollMomentumWidget: Widget | null = null;
  private scrollVelocity = 0;
  private lastMomentumTime = 0;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  private dragStartX = 0;
  private dragStartY = 0;

  // Performance Monitoring
  private lastFpsTime = performance.now();
  private lastTradeCount = 0;
  private lastBytesCount = 0;
  private frameCount = 0;
  private fps = 0;
  private fpsEl: HTMLElement | null = null;
  private wsManager: WSManager | null = null;

  // DOM Overlays
  private uiLayer: HTMLDivElement;
  private scrollOverlay: HTMLDivElement;
  private scrollContent: HTMLDivElement;
  private isProgrammaticScroll = false;
  private lastProgrammaticScrollTop: number | null = null;

  // Callbacks
  public onSymbolClick?: (widget: Widget, x: number, y: number) => void;
  public onCloseClick?: (widget: Widget) => void;
  public onLayoutChange?: () => void;
  public onZoomChange?: (zoom: number) => void;

  constructor(canvasId: string, uiLayerId: string) {
    this.canvas = document.getElementById(canvasId) as HTMLCanvasElement;
    this.uiLayer = document.getElementById(uiLayerId) as HTMLDivElement;
    this.ctx = this.canvas.getContext("2d")!;

    this.fpsEl = document.getElementById("fps-counter");

    // Initialize Singleton Scroll Overlay FIRST before resize triggers syncScrollOverlay
    this.scrollOverlay = document.createElement("div");
    this.scrollOverlay.style.position = "absolute";
    this.scrollOverlay.style.overflowY = "auto";
    this.scrollOverlay.style.overflowX = "hidden";
    this.scrollOverlay.style.pointerEvents = "auto";
    this.scrollOverlay.style.display = "none";
    this.scrollOverlay.className = "widget-scroll-overlay";

    this.scrollContent = document.createElement("div");
    this.scrollContent.style.width = "100%";
    this.scrollOverlay.appendChild(this.scrollContent);

    this.scrollOverlay.addEventListener("scroll", () => {
      if (
        this.isProgrammaticScroll ||
        this.isScrollingBody ||
        this.scrollMomentumWidget
      ) {
        return;
      }
      if (
        this.lastProgrammaticScrollTop !== null &&
        this.scrollOverlay.scrollTop === this.lastProgrammaticScrollTop
      ) {
        this.lastProgrammaticScrollTop = null;
        return;
      }
      this.lastProgrammaticScrollTop = null;
      if (this.activeWidget) {
        this.activeWidget.scrollY = this.scrollOverlay.scrollTop;
      }
    });
    this.scrollOverlay.addEventListener("pointerdown", () => {
      this.stopScrollMomentum();
    });
    this.scrollOverlay.addEventListener(
      "wheel",
      e => {
        e.preventDefault();
        this.stopScrollMomentum();
        if (e.ctrlKey || !this.activeWidget) {
          this.zoomByWheel(e);
          return;
        }
        const deltaY = this.getNormalizedWheelDeltaY(e, this.activeWidget);
        const nextScroll = Math.min(
          Math.max(0, this.activeWidget.scrollY + deltaY),
          this.getMaxScrollY(this.activeWidget)
        );
        this.activeWidget.scrollY = nextScroll;
        this.setOverlayScrollTop(nextScroll);
      },
      { passive: false }
    );

    this.uiLayer.appendChild(this.scrollOverlay);

    this.resize();
    window.addEventListener("resize", () => this.resize());

    this.canvas.style.touchAction = "none"; // Critical for mobile touch dragging
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("wheel", this.onWheel, { passive: false });
    window.addEventListener("pointermove", this.onPointerMove);
    window.addEventListener("pointerup", this.onPointerUp);
    window.addEventListener("pointercancel", this.onPointerUp);

    this.loop();
  }

  public setWSManager(manager: WSManager) {
    this.wsManager = manager;
  }

  private resize() {
    this.dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.parentElement!.getBoundingClientRect();

    this.canvas.style.width = `${rect.width}px`;
    this.canvas.style.height = `${rect.height}px`;

    this.canvas.width = rect.width * this.dpr;
    this.canvas.height = rect.height * this.dpr;

    this.ctx.scale(this.dpr, this.dpr);
    this.updateGridPattern();
    this.syncScrollOverlay(); // Update positions on resize
  }

  private updateGridPattern() {
    const cache = document.createElement("canvas");
    cache.width = 30 * this.dpr;
    cache.height = 30 * this.dpr;
    const ctx = cache.getContext("2d")!;
    ctx.scale(this.dpr, this.dpr);

    const t = getTheme();
    ctx.fillStyle = t.bg;
    ctx.fillRect(0, 0, 30, 30);

    ctx.fillStyle = t.grid;
    ctx.beginPath();
    ctx.arc(15, 15, 1, 0, Math.PI * 2);
    ctx.fill();

    this.gridPattern = this.ctx.createPattern(cache, "repeat");
  }

  public addWidget(widget: Widget) {
    this.stopScrollMomentum();
    widget.x = (widget.x - this.cameraX) / this.cameraZoom;
    widget.y = (widget.y - this.cameraY) / this.cameraZoom;
    this.widgets.push(widget);
    this.activeWidget = widget;
    this.syncScrollOverlay();
    this.onLayoutChange?.();
  }

  public removeWidget(widget: Widget) {
    const idx = this.widgets.indexOf(widget);
    if (idx > -1) {
      if (this.scrollMomentumWidget === widget) {
        this.stopScrollMomentum();
      }
      this.widgets.splice(idx, 1);
      if (this.activeWidget === widget) {
        this.activeWidget = null;
        this.syncScrollOverlay();
      }
      this.onLayoutChange?.();
    }
  }

  public getWidgets() {
    return this.widgets;
  }

  // --- CAMERA LOGIC ---

  private triggerZoomEvent() {
    this.onZoomChange?.(this.cameraZoom);
  }

  public setZoom(zoom: number) {
    this.stopScrollMomentum();
    const rect = this.canvas.getBoundingClientRect();
    const screenX = rect.width / 2;
    const screenY = rect.height / 2;
    const newZoom = Math.min(Math.max(0.2, zoom), 3.0);
    this.zoomAt(screenX, screenY, newZoom);
  }

  public centerCamera() {
    this.stopScrollMomentum();
    if (this.widgets.length === 0) {
      this.cameraX = 0;
      this.cameraY = 0;
      this.cameraZoom = 1;
      this.triggerZoomEvent();
      this.syncScrollOverlay();
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const w of this.widgets) {
      if (w.x < minX) minX = w.x;
      if (w.y < minY) minY = w.y;
      if (w.x + w.width > maxX) maxX = w.x + w.width;
      if (w.y + w.height > maxY) maxY = w.y + w.height;
    }

    const boundsW = maxX - minX;
    const boundsH = maxY - minY;
    const rect = this.canvas.getBoundingClientRect();

    const padding = 40;
    const targetW = Math.max(1, rect.width - padding * 2);
    const targetH = Math.max(1, rect.height - padding * 2);

    const scaleX = targetW / boundsW;
    const scaleY = targetH / boundsH;
    let newZoom = Math.min(scaleX, scaleY);
    newZoom = Math.min(Math.max(0.2, newZoom), 1.0);

    this.cameraZoom = newZoom;

    const centerX = minX + boundsW / 2;
    const centerY = minY + boundsH / 2;

    this.cameraX = rect.width / 2 - centerX * this.cameraZoom;
    this.cameraY = rect.height / 2 - centerY * this.cameraZoom;

    this.triggerZoomEvent();
    this.syncScrollOverlay();
  }

  // --- DOM SCROLL OVERLAYS ---

  private syncScrollOverlay() {
    if (!this.activeWidget) {
      this.scrollOverlay.style.display = "none";
      return;
    }

    const headerHeight = WIDGET_LAYOUT.HEADER_HEIGHT;
    const inset = WIDGET_LAYOUT.INSET;
    // Update the absolute position of the wrapper using camera offset and zoom
    this.scrollOverlay.style.left = `${this.activeWidget.x * this.cameraZoom + this.cameraX + 2 * this.cameraZoom}px`;
    this.scrollOverlay.style.top = `${this.activeWidget.y * this.cameraZoom + this.cameraY + WIDGET_LAYOUT.HEADER_HEIGHT * this.cameraZoom}px`;
    this.scrollOverlay.style.width = `${this.activeWidget.width - inset * 2}px`;
    this.scrollOverlay.style.height = `${this.activeWidget.height - headerHeight - inset}px`; // Leave bottom space for handle
    this.scrollOverlay.style.transform = `scale(${this.cameraZoom})`;
    this.scrollOverlay.style.transformOrigin = "top left";
    this.scrollOverlay.style.display = "block";

    const tradesHeight =
      WIDGET_LAYOUT.MAX_SCROLL_ROWS * WIDGET_LAYOUT.ROW_HEIGHT + 20;
    const newHeightStr = `${Math.max(this.scrollOverlay.clientHeight, tradesHeight)}px`;
    if (this.scrollContent.style.height !== newHeightStr) {
      this.scrollContent.style.height = newHeightStr;
    }

    this.setOverlayScrollTop(this.activeWidget.scrollY);
  }

  private getMaxScrollY(widget: Widget): number {
    const viewportHeight = Math.max(
      0,
      widget.height - WIDGET_LAYOUT.HEADER_HEIGHT - WIDGET_LAYOUT.INSET
    );
    const contentHeight =
      WIDGET_LAYOUT.MAX_SCROLL_ROWS * WIDGET_LAYOUT.ROW_HEIGHT + 20;
    return Math.max(0, contentHeight - viewportHeight);
  }

  private stopScrollMomentum() {
    this.scrollMomentumWidget = null;
    this.scrollVelocity = 0;
  }

  private setOverlayScrollTop(scrollY: number) {
    this.isProgrammaticScroll = true;
    this.scrollOverlay.scrollTop = scrollY;
    this.lastProgrammaticScrollTop = this.scrollOverlay.scrollTop;
    this.isProgrammaticScroll = false;
  }

  private getNormalizedWheelDeltaY(e: WheelEvent, widget: Widget): number {
    if (e.deltaMode === 1) return e.deltaY * WIDGET_LAYOUT.ROW_HEIGHT;
    if (e.deltaMode === 2) return e.deltaY * widget.height;
    return e.deltaY;
  }

  private zoomByWheel(e: WheelEvent) {
    const rect = this.canvas.getBoundingClientRect();
    const screenX = e.clientX - rect.left;
    const screenY = e.clientY - rect.top;

    const zoomSensitivity = APP_CONFIG.WHEEL_ZOOM_SENSITIVITY;
    const delta = -e.deltaY * zoomSensitivity;
    let newZoom = this.cameraZoom * (1 + delta);
    newZoom = Math.min(Math.max(0.2, newZoom), 3.0);

    this.zoomAt(screenX, screenY, newZoom);
  }

  // --- INTERACTION LOGIC ---

  private getPinchDistance(): number {
    const pts = Array.from(this.activePointers.values());
    if (pts.length < 2) return 0;
    const dx = pts[0].clientX - pts[1].clientX;
    const dy = pts[0].clientY - pts[1].clientY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  private getPinchCenter(): { screenX: number; screenY: number } {
    const pts = Array.from(this.activePointers.values());
    const rect = this.canvas.getBoundingClientRect();
    const cx = (pts[0].clientX + pts[1].clientX) / 2 - rect.left;
    const cy = (pts[0].clientY + pts[1].clientY) / 2 - rect.top;
    return { screenX: cx, screenY: cy };
  }

  private zoomAt(screenX: number, screenY: number, newZoom: number) {
    const worldX = (screenX - this.cameraX) / this.cameraZoom;
    const worldY = (screenY - this.cameraY) / this.cameraZoom;

    this.cameraZoom = newZoom;

    this.cameraX = screenX - worldX * this.cameraZoom;
    this.cameraY = screenY - worldY * this.cameraZoom;

    this.triggerZoomEvent();
    this.syncScrollOverlay();
  }

  private onWheel = (e: WheelEvent) => {
    e.preventDefault(); // Prevent page scroll
    this.stopScrollMomentum();
    const rect = this.canvas.getBoundingClientRect();
    const screenX = e.clientX - rect.left;
    const screenY = e.clientY - rect.top;
    const x = (screenX - this.cameraX) / this.cameraZoom;
    const y = (screenY - this.cameraY) / this.cameraZoom;

    if (!e.ctrlKey) {
      for (let i = this.widgets.length - 1; i >= 0; i--) {
        const widget = this.widgets[i];
        if (widget.isHit(x, y)) {
          if (!widget.isHitHeader(x, y)) {
            if (this.activeWidget !== widget) {
              this.bringToFront(i);
              this.activeWidget = widget;
            }
            const deltaY = this.getNormalizedWheelDeltaY(e, widget);
            widget.scrollY = Math.min(
              Math.max(0, widget.scrollY + deltaY),
              this.getMaxScrollY(widget)
            );
            this.syncScrollOverlay();
            return;
          }
          break;
        }
      }
    }

    this.zoomByWheel(e);
  };

  private onPointerDown = (e: PointerEvent) => {
    this.stopScrollMomentum();
    this.activePointers.set(e.pointerId, e);

    if (this.activePointers.size >= 2) {
      this.lastPinchDistance = this.getPinchDistance();
      this.isPanning = false;
      this.isDragging = false;
      this.isScrollingBody = false;
      this.scrollSamples = [];
      this.resizeEdge = null;
      this.activeWidget = null;
      this.scrollOverlay.style.display = "none";
      return;
    }

    const rect = this.canvas.getBoundingClientRect();
    const screenX = e.clientX - rect.left;
    const screenY = e.clientY - rect.top;
    const x = (screenX - this.cameraX) / this.cameraZoom;
    const y = (screenY - this.cameraY) / this.cameraZoom;

    for (let i = this.widgets.length - 1; i >= 0; i--) {
      const widget = this.widgets[i];
      const edge = widget.getHitEdge(x, y);

      if (widget.isHit(x, y) || edge) {
        if (this.activeWidget !== widget) {
          this.bringToFront(i);
          this.activeWidget = widget;
        }

        // Active widget interactions
        if (edge) {
          this.resizeEdge = edge;

          const edgeCursorMap: Record<string, string> = {
            n: "ns-resize",
            s: "ns-resize",
            e: "ew-resize",
            w: "ew-resize",
            nw: "nwse-resize",
            se: "nwse-resize",
            ne: "nesw-resize",
            sw: "nesw-resize"
          };
          this.canvas.style.cursor = edgeCursorMap[edge];

          this.dragStartX = x;
          this.dragStartY = y;
          this.dragStartBounds = {
            x: widget.x,
            y: widget.y,
            w: widget.width,
            h: widget.height
          };

          this.scrollOverlay.style.display = "none";
          return;
        }

        if (widget.isHitHeader(x, y)) {
          this.isDragging = true;
          this.dragOffsetX = x - widget.x;
          this.dragOffsetY = y - widget.y;
          this.dragStartX = x;
          this.dragStartY = y;
          this.canvas.style.cursor = "grabbing";
          this.scrollOverlay.style.display = "none";
          return;
        }

        // Hit widget body: immediately support touch drag-scrolling on the first swipe
        if (e.pointerType === "touch") {
          this.isScrollingBody = true;
          this.dragStartY = y;
          this.scrollStartY = widget.scrollY;
          this.scrollSamples = [{ y, t: performance.now() }];
          this.syncScrollOverlay();
        } else {
          this.syncScrollOverlay();
        }
        return;
      }
    }

    // Clicked background, trigger panning
    this.activeWidget = null;
    this.isPanning = true;
    this.dragStartX = screenX;
    this.dragStartY = screenY;
    this.canvas.style.cursor = "grabbing";
    this.syncScrollOverlay();
  };

  private onPointerMove = (e: PointerEvent) => {
    this.activePointers.set(e.pointerId, e);

    if (this.activePointers.size >= 2 && this.lastPinchDistance !== null) {
      const currentDist = this.getPinchDistance();
      if (currentDist > 0) {
        const deltaDist = currentDist - this.lastPinchDistance;
        const rawDelta = deltaDist / currentDist;
        const sensitivity = APP_CONFIG.PINCH_ZOOM_SENSITIVITY;
        const zoomDelta = rawDelta * sensitivity;

        let newZoom = this.cameraZoom * (1 + zoomDelta);
        newZoom = Math.min(Math.max(0.2, newZoom), 3.0);

        const center = this.getPinchCenter();
        this.zoomAt(center.screenX, center.screenY, newZoom);
      }
      this.lastPinchDistance = currentDist;
      return;
    }

    const rect = this.canvas.getBoundingClientRect();
    const screenX = e.clientX - rect.left;
    const screenY = e.clientY - rect.top;
    const x = (screenX - this.cameraX) / this.cameraZoom;
    const y = (screenY - this.cameraY) / this.cameraZoom;

    if (this.isPanning) {
      this.cameraX += screenX - this.dragStartX;
      this.cameraY += screenY - this.dragStartY;
      this.dragStartX = screenX;
      this.dragStartY = screenY;
      this.syncScrollOverlay();
      return;
    }

    if (this.activeWidget) {
      if (this.resizeEdge) {
        const dx = x - this.dragStartX;
        const dy = y - this.dragStartY;
        const b = this.dragStartBounds;

        let newX = b.x;
        let newY = b.y;
        let newW = b.w;
        let newH = b.h;

        const minW =
          this.activeWidget.symbolId === APP_CONFIG.WILDCARD_SYMBOL_ID
            ? WIDGET_LAYOUT.MIN_WIDTH_WILDCARD
            : WIDGET_LAYOUT.MIN_WIDTH_NORMAL;

        if (this.resizeEdge.includes("e")) newW = Math.max(minW, b.w + dx);
        if (this.resizeEdge.includes("s"))
          newH = Math.max(WIDGET_LAYOUT.MIN_HEIGHT, b.h + dy);

        if (this.resizeEdge.includes("w")) {
          newW = Math.max(minW, b.w - dx);
          newX = b.x + (b.w - newW); // Shift X to keep right edge pinned
        }
        if (this.resizeEdge.includes("n")) {
          newH = Math.max(WIDGET_LAYOUT.MIN_HEIGHT, b.h - dy);
          newY = b.y + (b.h - newH); // Shift Y to keep bottom edge pinned
        }

        this.activeWidget.x = newX;
        this.activeWidget.y = newY;
        this.activeWidget.width = newW;
        this.activeWidget.height = newH;
      } else if (this.isDragging) {
        this.activeWidget.x = x - this.dragOffsetX;
        this.activeWidget.y = y - this.dragOffsetY;
      } else if (this.isScrollingBody) {
        const dy = this.dragStartY - y;
        const nextScroll = Math.min(
          Math.max(0, this.scrollStartY + dy),
          this.getMaxScrollY(this.activeWidget)
        );
        this.activeWidget.scrollY = nextScroll;
        this.setOverlayScrollTop(nextScroll);

        const now = performance.now();
        this.scrollSamples.push({ y, t: now });
        while (
          this.scrollSamples.length > 0 &&
          now - this.scrollSamples[0].t > 100
        ) {
          this.scrollSamples.shift();
        }
        return;
      }
      if (this.resizeEdge || this.isDragging) return;
    }

    let cursor = "default";
    for (let i = this.widgets.length - 1; i >= 0; i--) {
      const widget = this.widgets[i];
      const edge = widget.getHitEdge(x, y);

      if (widget.isHit(x, y) || edge) {
        if (edge) {
          const edgeCursorMap: Record<string, string> = {
            n: "ns-resize",
            s: "ns-resize",
            e: "ew-resize",
            w: "ew-resize",
            nw: "nwse-resize",
            se: "nwse-resize",
            ne: "nesw-resize",
            sw: "nesw-resize"
          };
          cursor = edgeCursorMap[edge];
        } else if (
          widget.isHitHeaderClose(x, y) ||
          widget.isHitHeaderSymbol(x, y)
        ) {
          cursor = "pointer";
        } else if (widget.isHitHeader(x, y)) {
          cursor = "grab";
        } else {
          cursor = "default";
        }
        break; // Top-most widget found, stop checking below
      }
    }
    this.canvas.style.cursor = cursor;
  };

  private onPointerUp = (e: PointerEvent) => {
    this.activePointers.delete(e.pointerId);
    if (this.activePointers.size < 2) {
      this.lastPinchDistance = null;
    }

    if (this.isPanning) {
      this.isPanning = false;
      this.canvas.style.cursor = "default";
      return;
    }

    if (this.activeWidget) {
      if (this.isDragging && e.type !== "pointercancel") {
        const rect = this.canvas.getBoundingClientRect();
        const screenX = e.clientX - rect.left;
        const screenY = e.clientY - rect.top;
        const x = (screenX - this.cameraX) / this.cameraZoom;
        const y = (screenY - this.cameraY) / this.cameraZoom;
        const dx = x - this.dragStartX;
        const dy = y - this.dragStartY;
        const distance = Math.sqrt(dx * dx + dy * dy);
        const screenDistance = distance * this.cameraZoom;
        const clickThreshold = e.pointerType === "touch" ? 10 : 5;

        // Treat short drags as clicks
        if (screenDistance < clickThreshold) {
          if (this.activeWidget.isHitHeaderClose(x, y)) {
            this.onCloseClick?.(this.activeWidget);
          } else if (this.activeWidget.isHitHeaderSymbol(x, y)) {
            this.onSymbolClick?.(this.activeWidget, e.clientX, e.clientY);
          }
        }
      }

      if (this.isScrollingBody && e.type !== "pointercancel") {
        const rect = this.canvas.getBoundingClientRect();
        const screenY = e.clientY - rect.top;
        const y = (screenY - this.cameraY) / this.cameraZoom;
        const now = performance.now();

        if (
          this.scrollSamples.length > 0 &&
          now - this.scrollSamples[this.scrollSamples.length - 1].t <= 80
        ) {
          this.scrollSamples = this.scrollSamples.filter(s => now - s.t <= 100);
          this.scrollSamples.push({ y, t: now });

          if (this.scrollSamples.length >= 2) {
            const first = this.scrollSamples[0];
            const last = this.scrollSamples[this.scrollSamples.length - 1];
            const dt = last.t - first.t;
            if (dt > 0) {
              const rawVelocity = Math.min(
                Math.max((first.y - last.y) / dt, -6),
                6
              );
              if (Math.abs(rawVelocity) > 0.05) {
                this.scrollMomentumWidget = this.activeWidget;
                this.scrollVelocity = rawVelocity;
                this.lastMomentumTime = now;
              }
            }
          }
        }
      }

      this.isDragging = false;
      this.isScrollingBody = false;
      this.scrollSamples = [];
      this.resizeEdge = null;
      this.syncScrollOverlay(); // Put DOM overlays back over canvas exactly matching new bounds
      this.onLayoutChange?.();
    }
  };

  private bringToFront(index: number) {
    const widget = this.widgets.splice(index, 1)[0];
    this.widgets.push(widget);
  }

  // --- RENDER LOOP ---

  private loop = () => {
    const now = performance.now();
    this.frameCount++;

    if (this.scrollMomentumWidget) {
      const dt = Math.min(now - this.lastMomentumTime, 50);
      this.lastMomentumTime = now;

      if (dt > 0) {
        const tau = 325;
        const decay = Math.exp(-dt / tau);
        const delta = this.scrollVelocity * tau * (1 - decay);
        const maxScroll = this.getMaxScrollY(this.scrollMomentumWidget);
        const nextScroll = Math.min(
          Math.max(0, this.scrollMomentumWidget.scrollY + delta),
          maxScroll
        );

        const hitEdge =
          (nextScroll === 0 && this.scrollVelocity < 0) ||
          (nextScroll === maxScroll && this.scrollVelocity > 0);

        this.scrollMomentumWidget.scrollY = nextScroll;
        this.scrollVelocity *= decay;

        if (this.scrollMomentumWidget === this.activeWidget) {
          this.setOverlayScrollTop(nextScroll);
        }

        if (hitEdge || Math.abs(this.scrollVelocity) < 0.02) {
          this.stopScrollMomentum();
        }
      }
    }

    if (now - this.lastFpsTime >= APP_CONFIG.FPS_THROTTLE_MS) {
      const elapsedMs = now - this.lastFpsTime;

      if (elapsedMs > APP_CONFIG.FPS_THROTTLE_MS * 2) {
        // Tab was asleep. Reset baselines to prevent a massive catch-up spike.
        this.frameCount = 0;
        this.lastFpsTime = now;
        if (this.wsManager) {
          this.lastBytesCount = this.wsManager.totalBytesReceived;
          this.lastTradeCount = this.wsManager.totalTradesReceived;
        }
      } else {
        const elapsedSec = elapsedMs / 1000;
        this.fps = Math.round(this.frameCount / elapsedSec);
        this.frameCount = 0;
        this.lastFpsTime = now;

        if (this.fpsEl) {
          this.fpsEl.innerText = `FPS: ${this.fps}`;
          this.fpsEl.style.color =
            this.fps >= 50 ? "#00e676" : this.fps >= 30 ? "#ffb300" : "#ff1744";
        }

        if (this.wsManager) {
          // Memory
          const memCounter = document.getElementById("mem-counter");
          const perf = performance as Performance & {
            memory?: { usedJSHeapSize: number };
          };
          if (memCounter && perf.memory) {
            const used = Math.round(perf.memory.usedJSHeapSize / 1024 / 1024);
            memCounter.innerText = `Mem: ${used} MB`;
          }

          // Data/s (Bandwidth)
          const bytesPerSec =
            (this.wsManager.totalBytesReceived - this.lastBytesCount) /
            elapsedSec;
          this.lastBytesCount = this.wsManager.totalBytesReceived;
          const kbps = (bytesPerSec / 1024).toFixed(1);

          const dataCounter = document.getElementById("data-counter");
          if (dataCounter) {
            const isHigh =
              bytesPerSec > APP_CONFIG.HIGH_BANDWIDTH_WARNING_KBPS * 1024;
            dataCounter.innerText = `Data: ${kbps} KB/s${isHigh ? " ⚠️" : ""}`;
            dataCounter.style.color = isHigh
              ? UI_COLORS.TEXT_WARNING
              : "var(--text-secondary)";
          }

          // Trades/s
          const tradesPerSec = Math.round(
            (this.wsManager.totalTradesReceived - this.lastTradeCount) /
              elapsedSec
          );
          this.lastTradeCount = this.wsManager.totalTradesReceived;

          const tradeCounter = document.getElementById("trade-counter");
          if (tradeCounter)
            tradeCounter.innerText = `Trades/s: ${tradesPerSec}`;
        }
      }
    }

    const rect = this.canvas.getBoundingClientRect();

    // Check for theme changes to regenerate pattern
    const currentThemeName = localStorage.getItem("theme") || "light";
    if (this.lastThemeName !== currentThemeName) {
      this.lastThemeName = currentThemeName;
      this.updateGridPattern();
    }

    const t = getTheme();
    this.ctx.fillStyle = t.bg;
    this.ctx.fillRect(0, 0, rect.width, rect.height);

    if (this.gridPattern) {
      this.ctx.save();
      this.ctx.translate(this.cameraX, this.cameraY);
      this.ctx.scale(this.cameraZoom, this.cameraZoom);
      this.ctx.fillStyle = this.gridPattern;
      const fillW = rect.width / this.cameraZoom;
      const fillH = rect.height / this.cameraZoom;
      this.ctx.fillRect(
        -this.cameraX / this.cameraZoom,
        -this.cameraY / this.cameraZoom,
        fillW,
        fillH
      );
      this.ctx.restore();
    }

    this.ctx.save();
    this.ctx.translate(this.cameraX, this.cameraY);
    this.ctx.scale(this.cameraZoom, this.cameraZoom);

    for (const widget of this.widgets) {
      if (widget === this.activeWidget) {
        const tradesHeight = 100 * 24 + 20; // Assume max 100 rows for consistent scrollbar thumb size
        const newHeightStr = `${Math.max(this.scrollOverlay.clientHeight, tradesHeight)}px`;
        if (this.scrollContent.style.height !== newHeightStr) {
          this.scrollContent.style.height = newHeightStr;
        }
      }

      // Widget Culling (World Space vs Screen Bounds)
      const worldLeft = -this.cameraX / this.cameraZoom;
      const worldRight = (-this.cameraX + rect.width) / this.cameraZoom;
      const worldTop = -this.cameraY / this.cameraZoom;
      const worldBottom = (-this.cameraY + rect.height) / this.cameraZoom;

      if (
        widget.x + widget.width > worldLeft &&
        widget.x < worldRight &&
        widget.y + widget.height > worldTop &&
        widget.y < worldBottom
      ) {
        widget.draw(this.ctx, widget === this.activeWidget);
      }
    }

    this.ctx.restore();

    requestAnimationFrame(this.loop);
  };
}
