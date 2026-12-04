/**
 * EscenaToldo - Animación arquitectónica realista en HTML5 Canvas (60 FPS, HiDPI)
 * Patio residencial texturizado, ropa tendida con pliegues naturales,
 * toldo retráctil mecánico de lona tejida, foco indicador de pared y física de lluvia.
 */
(function (global) {
  "use strict";

  const SCENE_W = 960;
  const SCENE_H = 540;
  const HORIZON_Y = 368;
  const WALL_RIGHT_X = 258;
  const CASSETTE_X = 236;
  const CASSETTE_Y = 114;
  const AWNING_START_X = 264;
  const AWNING_START_Y = 126;
  const AWNING_MAX_X = 796;
  const AWNING_MAX_Y = 186;
  const POST_X = 732;
  const LINE_START = { x: 260, y: 208 };
  const LINE_END = { x: 730, y: 206 };
  const LINE_SAG = 16;
  const DROP_COUNT = 165;

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function lerpColor(c1, c2, t) {
    const k = clamp(t, 0, 1);
    return [
      Math.round(c1[0] + (c2[0] - c1[0]) * k),
      Math.round(c1[1] + (c2[1] - c1[1]) * k),
      Math.round(c1[2] + (c2[2] - c1[2]) * k),
    ];
  }

  function rgb(c, a = 1) {
    if (a >= 0.999) return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
    return `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a.toFixed(3)})`;
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
  }

  function catenaryY(t) {
    return (
      LINE_START.y +
      (LINE_END.y - LINE_START.y) * t +
      LINE_SAG * 4 * t * (1 - t)
    );
  }

  // PRNG determinista para texturas y detalles naturales sin parpadeo
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  class EscenaToldo {
    constructor(canvasElement) {
      if (!canvasElement || typeof canvasElement.getContext !== "function") {
        throw new Error("EscenaToldo requiere un elemento <canvas> válido.");
      }

      this.canvas = canvasElement;
      this.ctx = canvasElement.getContext("2d");
      this.destroyed = false;
      this.rafId = null;
      this.lastTime = 0;
      this.elapsed = 0;
      this.rollerAngle = 0;

      this.viewport = {
        width: SCENE_W,
        height: SCENE_H,
        dpr: 1,
        scale: 1,
        offsetX: 0,
        offsetY: 0,
      };

      this.target = {
        progreso: 0,
        luz: 1200,
        temperatura: 25,
        umbralLuz: 2000,
        umbralTemp: 30,
        lluvia: false,
        motorMoviendo: false,
        direccionMotor: "DETENIDO",
        nodo: "SISTEMA_ESTABLE",
      };

      this.state = {
        progreso: 0,
        luz: 1200,
        temperatura: 25,
        rainIntensity: 0,
        sunHeatIntensity: 0,
        wetness: 0,
      };

      this.textures = this._buildProceduralTextures();
      this.clouds = this._initClouds();
      this.drops = this._initRainDrops();
      this.splashes = [];
      this.rings = [];
      this.edgeDrips = [];
      this.foliageLeaves = this._initGardenFoliage();
      this.garments = [
        { type: "tshirt_terracotta", t: 0.13, phase: 0.3, freq: 1.42, w: 48, h: 68 },
        { type: "tshirt_cream", t: 0.28, phase: 1.5, freq: 1.58, w: 46, h: 64 },
        { type: "jeans_indigo", t: 0.44, phase: 2.35, freq: 1.2, w: 44, h: 88 },
        { type: "towel_sage", t: 0.60, phase: 0.9, freq: 1.32, w: 44, h: 74 },
        { type: "shirt_sky", t: 0.76, phase: 2.85, freq: 1.48, w: 48, h: 70 },
      ];

      this._onResize = () => this._updateCanvasSize();
      this._onLoop = (ts) => this._tick(ts);

      this._bindResize();
      this._updateCanvasSize();
      this.rafId = global.requestAnimationFrame(this._onLoop);
    }

    _buildProceduralTextures() {
      const out = { stucco: null, canvasWeave: null, clay: null };
      if (typeof document === "undefined" || typeof document.createElement !== "function") {
        return out;
      }
      try {
        // 1. Grano fino de aplanado / estuco para la fachada
        const stCanvas = document.createElement("canvas");
        stCanvas.width = 96;
        stCanvas.height = 96;
        const sctx = stCanvas.getContext("2d");
        if (sctx) {
          const rand = mulberry32(4109);
          for (let i = 0; i < 650; i++) {
            const x = rand() * 96;
            const y = rand() * 96;
            const r = 0.5 + rand() * 1.3;
            const light = rand() > 0.52;
            sctx.fillStyle = light
              ? `rgba(255, 250, 240, ${(0.05 + rand() * 0.06).toFixed(3)})`
              : `rgba(110, 88, 66, ${(0.04 + rand() * 0.055).toFixed(3)})`;
            sctx.fillRect(x, y, r, r);
          }
          if (typeof this.ctx.createPattern === "function") {
            out.stucco = this.ctx.createPattern(stCanvas, "repeat");
          }
        }

        // 2. Micro-trama de lona acrílica tejida para el toldo
        const wvCanvas = document.createElement("canvas");
        wvCanvas.width = 12;
        wvCanvas.height = 12;
        const wctx = wvCanvas.getContext("2d");
        if (wctx) {
          wctx.fillStyle = "rgba(255,255,255,0.06)";
          wctx.fillRect(0, 0, 12, 1);
          wctx.fillRect(0, 6, 12, 1);
          wctx.fillStyle = "rgba(15,23,42,0.06)";
          wctx.fillRect(0, 0, 1, 12);
          wctx.fillRect(6, 0, 1, 12);
          if (typeof this.ctx.createPattern === "function") {
            out.canvasWeave = this.ctx.createPattern(wvCanvas, "repeat");
          }
        }

        // 3. Textura sutil de cerámica / barro cocido para piso
        const clCanvas = document.createElement("canvas");
        clCanvas.width = 64;
        clCanvas.height = 64;
        const cctx = clCanvas.getContext("2d");
        if (cctx) {
          const rand = mulberry32(8213);
          for (let i = 0; i < 260; i++) {
            const x = rand() * 64;
            const y = rand() * 64;
            const light = rand() > 0.48;
            cctx.fillStyle = light
              ? `rgba(255, 230, 200, ${(0.03 + rand() * 0.04).toFixed(3)})`
              : `rgba(74, 30, 18, ${(0.035 + rand() * 0.045).toFixed(3)})`;
            cctx.fillRect(x, y, 1.2, 1.2);
          }
          if (typeof this.ctx.createPattern === "function") {
            out.clay = this.ctx.createPattern(clCanvas, "repeat");
          }
        }
      } catch (_err) {
        // En entornos de prueba sin DOM completo, continuar sin patrones offscreen
      }
      return out;
    }

    _initGardenFoliage() {
      const rand = mulberry32(1947);
      const clusters = [];
      const bases = [
        { x: 315, y: 314, rx: 56, ry: 44, tone: [72, 108, 64] },
        { x: 405, y: 300, rx: 68, ry: 54, tone: [58, 94, 54] },
        { x: 515, y: 312, rx: 64, ry: 44, tone: [76, 112, 66] },
        { x: 640, y: 306, rx: 72, ry: 50, tone: [60, 96, 56] },
        { x: 790, y: 294, rx: 82, ry: 58, tone: [64, 102, 58] },
        { x: 912, y: 310, rx: 64, ry: 48, tone: [52, 86, 48] },
      ];
      for (const b of bases) {
        const sub = [];
        for (let i = 0; i < 14; i++) {
          const ang = rand() * Math.PI * 2;
          const dist = Math.sqrt(rand()) * 0.85;
          sub.push({
            dx: Math.cos(ang) * b.rx * dist,
            dy: Math.sin(ang) * b.ry * dist,
            r: 10 + rand() * 14,
            shade: rand(),
          });
        }
        clusters.push({ ...b, sub });
      }
      return clusters;
    }

    setEstado(nuevoEstado) {
      if (this.destroyed || !nuevoEstado || typeof nuevoEstado !== "object") {
        return;
      }
      const s = nuevoEstado;
      if (typeof s.progreso === "number" && Number.isFinite(s.progreso)) {
        this.target.progreso = clamp(s.progreso, 0, 100);
      }
      if (typeof s.luz === "number" && Number.isFinite(s.luz)) {
        this.target.luz = clamp(s.luz, 0, 4095);
      }
      if (typeof s.temperatura === "number" && Number.isFinite(s.temperatura)) {
        this.target.temperatura = clamp(s.temperatura, -10, 60);
      }
      if (typeof s.umbralLuz === "number" && Number.isFinite(s.umbralLuz)) {
        this.target.umbralLuz = clamp(s.umbralLuz, 0, 4095);
      }
      if (typeof s.umbralTemp === "number" && Number.isFinite(s.umbralTemp)) {
        this.target.umbralTemp = clamp(s.umbralTemp, -10, 60);
      }
      if (s.lluvia !== undefined) {
        this.target.lluvia = Boolean(s.lluvia);
      }
      if (s.motorMoviendo !== undefined) {
        this.target.motorMoviendo = Boolean(s.motorMoviendo);
      }
      if (s.direccionMotor !== undefined) {
        this.target.direccionMotor = s.direccionMotor;
      }
      if (s.nodo !== undefined) {
        this.target.nodo = String(s.nodo || "SISTEMA_ESTABLE");
      }
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      if (this.rafId !== null) {
        global.cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      if (this.resizeObserver) {
        this.resizeObserver.disconnect();
        this.resizeObserver = null;
      }
      global.removeEventListener("resize", this._onResize);
      this.splashes.length = 0;
      this.rings.length = 0;
      this.edgeDrips.length = 0;
    }

    _bindResize() {
      if (typeof global.ResizeObserver === "function") {
        this.resizeObserver = new global.ResizeObserver(this._onResize);
        this.resizeObserver.observe(this.canvas);
        if (this.canvas.parentElement) {
          this.resizeObserver.observe(this.canvas.parentElement);
        }
      }
      global.addEventListener("resize", this._onResize);
    }

    _updateCanvasSize() {
      if (this.destroyed) return;
      const rect = this.canvas.getBoundingClientRect();
      const cssW = Math.max(1, Math.round(rect.width || this.canvas.clientWidth || SCENE_W));
      const cssH = Math.max(1, Math.round(rect.height || this.canvas.clientHeight || SCENE_H));
      const dpr = Math.min(global.devicePixelRatio || 1, 3);

      const targetW = Math.round(cssW * dpr);
      const targetH = Math.round(cssH * dpr);

      if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
        this.canvas.width = targetW;
        this.canvas.height = targetH;
      }

      const scale = Math.min(cssW / SCENE_W, cssH / SCENE_H);
      const offsetX = (cssW - SCENE_W * scale) * 0.5;
      const offsetY = (cssH - SCENE_H * scale) * 0.5;

      this.viewport.width = cssW;
      this.viewport.height = cssH;
      this.viewport.dpr = dpr;
      this.viewport.scale = scale;
      this.viewport.offsetX = offsetX;
      this.viewport.offsetY = offsetY;
    }

    _initClouds() {
      return [
        { x: 120, y: 66, scale: 1.05, speed: 9.5, layer: 0 },
        { x: 360, y: 50, scale: 1.28, speed: 12.5, layer: 1 },
        { x: 610, y: 74, scale: 1.1, speed: 8.8, layer: 0 },
        { x: 850, y: 56, scale: 1.32, speed: 11.4, layer: 1 },
        { x: 1030, y: 82, scale: 0.94, speed: 10.2, layer: 0 },
      ];
    }

    _initRainDrops() {
      const drops = [];
      for (let i = 0; i < DROP_COUNT; i++) {
        drops.push(this._resetDrop({ depth: i % 3 === 0 ? 0.65 : 1.0 }, true));
      }
      return drops;
    }

    _resetDrop(drop, randomY) {
      const d = drop.depth || 1.0;
      drop.x = -50 + Math.random() * (SCENE_W + 120);
      drop.y = randomY ? Math.random() * (SCENE_H - 20) : 16 + Math.random() * 55;
      drop.vy = (510 + Math.random() * 210) * (0.78 + d * 0.25);
      drop.vx = (64 + Math.random() * 26) * (0.8 + d * 0.2);
      drop.len = (11 + Math.random() * 11) * d;
      drop.alpha = (0.28 + Math.random() * 0.34) * d;
      drop.groundY = HORIZON_Y + 12 + Math.random() * (SCENE_H - HORIZON_Y - 22);
      return drop;
    }

    _spawnAwningSplash(x, y) {
      if (this.splashes.length > 150) return;
      const count = 2 + (Math.random() > 0.45 ? 1 : 0);
      for (let i = 0; i < count; i++) {
        this.splashes.push({
          x,
          y: y - 1,
          vx: (Math.random() - 0.25) * 85 + 26,
          vy: -(34 + Math.random() * 62),
          life: 0,
          maxLife: 0.2 + Math.random() * 0.16,
          size: 1.0 + Math.random() * 1.3,
        });
      }
    }

    _spawnGroundRing(x, y) {
      if (this.rings.length > 75) return;
      this.rings.push({
        x,
        y,
        r: 1.4,
        maxR: 6.5 + Math.random() * 6.5,
        life: 0,
        maxLife: 0.34 + Math.random() * 0.16,
      });
    }

    _tick(timestamp) {
      if (this.destroyed) return;
      if (!this.lastTime) this.lastTime = timestamp;
      const rawDt = (timestamp - this.lastTime) / 1000;
      const dt = clamp(rawDt, 0.001, 0.05);
      this.lastTime = timestamp;
      this.elapsed += dt;

      this._updateSimulation(dt);
      this._render();

      this.rafId = global.requestAnimationFrame(this._onLoop);
    }

    _updateSimulation(dt) {
      const kPos = 1 - Math.exp(-7.5 * dt);
      const kEnv = 1 - Math.exp(-3.4 * dt);

      this.state.progreso = lerp(this.state.progreso, this.target.progreso, kPos);
      this.state.luz = lerp(this.state.luz, this.target.luz, kEnv);
      this.state.temperatura = lerp(this.state.temperatura, this.target.temperatura, kEnv);
      this.state.rainIntensity = lerp(
        this.state.rainIntensity,
        this.target.lluvia ? 1 : 0,
        kEnv
      );

      const hotOrBright =
        !this.target.lluvia &&
        (this.state.luz >= this.target.umbralLuz ||
          this.state.temperatura >= this.target.umbralTemp);
      this.state.sunHeatIntensity = lerp(
        this.state.sunHeatIntensity,
        hotOrBright ? 1 : 0,
        kEnv
      );

      let targetWet = 0;
      if (this.target.lluvia) {
        if (this.state.progreso < 55) {
          targetWet = 1;
        } else if (this.state.progreso >= 72) {
          targetWet = 0;
        } else {
          targetWet = 1 - smoothstep(55, 72, this.state.progreso);
        }
      }
      const kWet = 1 - Math.exp(-(targetWet > this.state.wetness ? 2.1 : 1.3) * dt);
      this.state.wetness = lerp(this.state.wetness, targetWet, kWet);

      if (this.target.motorMoviendo) {
        const dirText = String(this.target.direccionMotor || "").toUpperCase();
        const dirSign =
          dirText.includes("REC") ||
          dirText.includes("RET") ||
          dirText.includes("CER") ||
          this.target.direccionMotor === -1
            ? -1
            : 1;
        this.rollerAngle += dt * 4.8 * dirSign;
      }

      const cloudSpeedBoost = this.target.lluvia ? 1.15 : 0.42;
      for (const c of this.clouds) {
        c.x += c.speed * cloudSpeedBoost * dt;
        if (c.x > SCENE_W + 190) {
          c.x = -190;
        }
      }

      const p = clamp(this.state.progreso / 100, 0, 1);
      const awningTipX = lerp(AWNING_START_X, AWNING_MAX_X, p);
      const awningTipY = lerp(AWNING_START_Y, AWNING_MAX_Y, p);
      const awningActive = p > 0.03;

      if (this.state.rainIntensity > 0.02) {
        for (const d of this.drops) {
          const prevY = d.y;
          d.x += d.vx * dt;
          d.y += d.vy * dt;

          let hitAwning = false;
          if (awningActive && d.x >= AWNING_START_X - 2 && d.x <= awningTipX + 2) {
            const u = clamp((d.x - AWNING_START_X) / Math.max(1, awningTipX - AWNING_START_X), 0, 1);
            const roofY = lerp(AWNING_START_Y, awningTipY, u);
            if (prevY <= roofY + 8 && d.y >= roofY) {
              this._spawnAwningSplash(d.x, roofY);
              this._resetDrop(d, false);
              hitAwning = true;
            }
          }

          if (!hitAwning && d.y >= d.groundY) {
            const underAwning =
              awningActive &&
              d.x >= AWNING_START_X &&
              d.x <= awningTipX - 4 &&
              d.groundY > AWNING_START_Y;
            if (!underAwning) {
              this._spawnGroundRing(d.x, d.groundY);
            }
            this._resetDrop(d, false);
          }

          if (d.x > SCENE_W + 85) {
            d.x = -35;
          }
        }

        // Escurrimiento de gotas desde el faldón frontal del toldo cuando llueve
        if (awningActive && p > 0.25 && this.edgeDrips.length < 22 && Math.random() < dt * 14) {
          this.edgeDrips.push({
            x: awningTipX - 2 - Math.random() * 14,
            y: awningTipY + 21,
            vx: 10 + Math.random() * 12,
            vy: 30 + Math.random() * 40,
            groundY: HORIZON_Y + 32 + Math.random() * 46,
          });
        }
      }

      for (let i = this.edgeDrips.length - 1; i >= 0; i--) {
        const dr = this.edgeDrips[i];
        dr.vy += 490 * dt;
        dr.x += dr.vx * dt;
        dr.y += dr.vy * dt;
        if (dr.y >= dr.groundY) {
          this._spawnGroundRing(dr.x, dr.groundY);
          this.edgeDrips.splice(i, 1);
        }
      }

      for (let i = this.splashes.length - 1; i >= 0; i--) {
        const sp = this.splashes[i];
        sp.life += dt;
        if (sp.life >= sp.maxLife) {
          this.splashes.splice(i, 1);
          continue;
        }
        sp.vy += 320 * dt;
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
      }

      for (let i = this.rings.length - 1; i >= 0; i--) {
        const rg = this.rings[i];
        rg.life += dt;
        if (rg.life >= rg.maxLife) {
          this.rings.splice(i, 1);
          continue;
        }
        const k = rg.life / rg.maxLife;
        rg.r = 1.4 + (rg.maxR - 1.4) * k;
      }
    }

    _getSkyPalette() {
      const luz = this.state.luz;
      const rain = this.state.rainIntensity;
      const heat = this.state.sunHeatIntensity;

      const lowTop = [78, 96, 122];
      const lowMid = [132, 148, 170];
      const lowBot = [208, 192, 184];

      const medTop = [58, 128, 206];
      const medMid = [124, 184, 236];
      const medBot = [214, 234, 248];

      const highTop = [46, 114, 196];
      const highMid = [128, 186, 232];
      const highBot = [248, 226, 182];

      let top;
      let mid;
      let bot;

      if (luz <= 1300) {
        const t = smoothstep(220, 1300, luz);
        top = lerpColor(lowTop, medTop, t);
        mid = lerpColor(lowMid, medMid, t);
        bot = lerpColor(lowBot, medBot, t);
      } else {
        const t = smoothstep(1400, 3200, luz);
        top = lerpColor(medTop, highTop, t);
        mid = lerpColor(medMid, highMid, t);
        bot = lerpColor(medBot, highBot, t);
      }

      if (heat > 0.01) {
        bot = lerpColor(bot, [252, 218, 148], heat * 0.58);
        mid = lerpColor(mid, [164, 206, 234], heat * 0.28);
      }

      const stormTop = [36, 48, 64];
      const stormMid = [66, 82, 102];
      const stormBot = [118, 132, 148];

      return {
        top: lerpColor(top, stormTop, rain),
        mid: lerpColor(mid, stormMid, rain),
        bot: lerpColor(bot, stormBot, rain),
        sunAlpha: clamp(smoothstep(120, 1750, luz) * 0.85 + 0.15, 0.15, 1) * (1 - rain * 0.95),
        warmGlow: heat * (1 - rain),
      };
    }

    _render() {
      const ctx = this.ctx;
      const { width, height, dpr, scale, offsetX, offsetY } = this.viewport;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      ctx.translate(offsetX, offsetY);
      ctx.scale(scale, scale);

      const padX = Math.ceil(offsetX / scale) + 4;
      const padY = Math.ceil(offsetY / scale) + 4;
      const fullBounds = {
        x: -padX,
        y: -padY,
        w: SCENE_W + padX * 2,
        h: SCENE_H + padY * 2,
      };

      const sky = this._getSkyPalette();
      const p = clamp(this.state.progreso / 100, 0, 1);
      const awningTipX = lerp(AWNING_START_X, AWNING_MAX_X, p);
      const awningTipY = lerp(AWNING_START_Y, AWNING_MAX_Y, p);

      this._drawSkyAndSun(ctx, sky, fullBounds);
      this._drawClouds(ctx);
      this._drawBackgroundGarden(ctx, fullBounds);
      this._drawPatioFloor(ctx, fullBounds, p, awningTipX);
      this._drawClotheslineAndPost(ctx, p, awningTipX);
      this._drawHouseFacade(ctx, fullBounds);
      this._drawAwningShadow(ctx, p, awningTipX, awningTipY);
      this._drawBougainvilleaPots(ctx);
      this._drawRetractableAwning(ctx, p, awningTipX, awningTipY);
      this._drawRainAndSplashes(ctx);
      this._drawAtmosphericGrade(ctx, fullBounds);

      ctx.restore();
    }

    _drawSkyAndSun(ctx, sky, bounds) {
      const grad = ctx.createLinearGradient(0, bounds.y, 0, HORIZON_Y);
      grad.addColorStop(0, rgb(sky.top));
      grad.addColorStop(0.55, rgb(sky.mid));
      grad.addColorStop(1, rgb(sky.bot));
      ctx.fillStyle = grad;
      ctx.fillRect(bounds.x, bounds.y, bounds.w, HORIZON_Y - bounds.y + 4);

      if (sky.warmGlow > 0.02) {
        const horizGlow = ctx.createRadialGradient(785, 110, 30, 785, 160, 520);
        horizGlow.addColorStop(0, `rgba(255, 232, 168, ${(0.34 * sky.warmGlow).toFixed(3)})`);
        horizGlow.addColorStop(0.5, `rgba(254, 206, 134, ${(0.14 * sky.warmGlow).toFixed(3)})`);
        horizGlow.addColorStop(1, "rgba(254, 206, 134, 0)");
        ctx.fillStyle = horizGlow;
        ctx.fillRect(bounds.x, bounds.y, bounds.w, HORIZON_Y - bounds.y + 4);
      }

      if (sky.sunAlpha > 0.03) {
        const sunX = 790;
        const sunY = 82;
        const sunScale = 0.88 + clamp(this.state.luz / 4095, 0, 1) * 0.24;

        // Resplandor atmosférico suave (realista, sin picos caricaturescos)
        const outerGlow = ctx.createRadialGradient(sunX, sunY, 10, sunX, sunY, 175 * sunScale);
        outerGlow.addColorStop(0, `rgba(255, 250, 224, ${(0.58 * sky.sunAlpha).toFixed(3)})`);
        outerGlow.addColorStop(0.28, `rgba(255, 230, 152, ${(0.24 * sky.sunAlpha).toFixed(3)})`);
        outerGlow.addColorStop(0.65, `rgba(254, 212, 128, ${(0.08 * sky.sunAlpha).toFixed(3)})`);
        outerGlow.addColorStop(1, "rgba(254, 212, 128, 0)");
        ctx.fillStyle = outerGlow;
        ctx.beginPath();
        ctx.arc(sunX, sunY, 175 * sunScale, 0, Math.PI * 2);
        ctx.fill();

        // Haces diagonales suaves cuando hay calor / sol fuerte
        if (sky.warmGlow > 0.03) {
          ctx.save();
          const beamAlpha = 0.075 * sky.warmGlow * (0.9 + 0.1 * Math.sin(this.elapsed * 0.9));
          for (let i = 0; i < 4; i++) {
            const bx = sunX - 20 - i * 42;
            const bw = 46 + i * 16;
            const bGrad = ctx.createLinearGradient(sunX, sunY, bx - 220, HORIZON_Y);
            bGrad.addColorStop(0, `rgba(255, 244, 198, ${(beamAlpha * 1.4).toFixed(3)})`);
            bGrad.addColorStop(1, "rgba(255, 244, 198, 0)");
            ctx.fillStyle = bGrad;
            ctx.beginPath();
            ctx.moveTo(sunX - 8, sunY);
            ctx.lineTo(sunX + 18, sunY + 10);
            ctx.lineTo(bx - 160 + bw, HORIZON_Y + 40);
            ctx.lineTo(bx - 210, HORIZON_Y + 40);
            ctx.closePath();
            ctx.fill();
          }
          ctx.restore();
        }

        const disk = ctx.createRadialGradient(sunX - 4, sunY - 4, 2, sunX, sunY, 24 * sunScale);
        disk.addColorStop(0, `rgba(255, 255, 245, ${sky.sunAlpha.toFixed(3)})`);
        disk.addColorStop(0.65, `rgba(255, 232, 152, ${(0.95 * sky.sunAlpha).toFixed(3)})`);
        disk.addColorStop(1, `rgba(248, 196, 86, ${(0.0).toFixed(3)})`);
        ctx.fillStyle = disk;
        ctx.beginPath();
        ctx.arc(sunX, sunY, 24 * sunScale, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    _drawClouds(ctx) {
      const rain = this.state.rainIntensity;
      const lowLightMist = smoothstep(1400, 300, this.state.luz) * 0.45;
      const cloudVis = Math.max(rain, 0.2 + lowLightMist);
      if (cloudVis <= 0.02) return;

      for (const c of this.clouds) {
        const s = c.scale;
        ctx.save();
        ctx.translate(c.x, c.y);
        ctx.scale(s, s);

        const rimTone = lerpColor([255, 254, 252], [132, 144, 160], rain);
        const midTone = lerpColor([238, 244, 250], [88, 102, 120], rain);
        const darkTone = lerpColor([206, 218, 232], [52, 64, 80], rain);

        const baseAlpha = rain > 0.15 ? lerp(0.42, 0.94, rain) : 0.25 + lowLightMist * 0.5;

        // Base plana sombreada de la nube
        ctx.fillStyle = rgb(darkTone, baseAlpha * 0.85);
        ctx.beginPath();
        ctx.ellipse(0, 15, 84, 16, 0, 0, Math.PI * 2);
        ctx.fill();

        const puffs = [
          { x: -50, y: 5, r: 23 },
          { x: -20, y: -10, r: 33 },
          { x: 18, y: -7, r: 30 },
          { x: 52, y: 6, r: 22 },
          { x: 2, y: 8, r: 26 },
        ];

        for (const pf of puffs) {
          const g = ctx.createRadialGradient(pf.x + 6, pf.y - 10, 4, pf.x, pf.y, pf.r);
          g.addColorStop(0, rgb(rimTone, baseAlpha));
          g.addColorStop(0.58, rgb(midTone, baseAlpha));
          g.addColorStop(1, rgb(darkTone, baseAlpha * 0.82));
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(pf.x, pf.y, pf.r, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }

    _drawBackgroundGarden(ctx, bounds) {
      const rainDark = this.state.rainIntensity * 0.22;

      // Silueta arquitectónica lejana de una casa vecina detrás de los árboles (profundidad real)
      const distWall = lerpColor([228, 220, 208], [136, 144, 152], rainDark + 0.18);
      const distRoof = lerpColor([184, 122, 98], [108, 92, 88], rainDark + 0.22);
      ctx.fillStyle = rgb(distWall, 0.72);
      ctx.fillRect(590, 258, 170, 74);
      ctx.fillStyle = rgb(distRoof, 0.72);
      ctx.beginPath();
      ctx.moveTo(580, 260);
      ctx.lineTo(675, 224);
      ctx.lineTo(772, 260);
      ctx.closePath();
      ctx.fill();

      // Cipreses de fondo con iluminación direccional
      const drawCypress = (cx, cy, rx, ry) => {
        const g = ctx.createLinearGradient(cx - rx, cy, cx + rx, cy);
        g.addColorStop(0, rgb(lerpColor([42, 74, 42], [28, 44, 34], rainDark)));
        g.addColorStop(0.65, rgb(lerpColor([64, 102, 56], [40, 58, 44], rainDark)));
        g.addColorStop(1, rgb(lerpColor([88, 130, 72], [52, 72, 54], rainDark)));
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
        ctx.fill();
      };
      drawCypress(866, 250, 22, 76);
      drawCypress(822, 272, 16, 56);

      // Arboleda con racimos de hojas iluminadas desde la derecha (sol)
      for (const cl of this.foliageLeaves) {
        const darkCol = lerpColor(
          [Math.round(cl.tone[0] * 0.68), Math.round(cl.tone[1] * 0.72), Math.round(cl.tone[2] * 0.72)],
          [32, 48, 38],
          rainDark
        );
        const midCol = lerpColor(cl.tone, [44, 66, 50], rainDark);
        const hiCol = lerpColor([118, 158, 92], [62, 84, 66], rainDark);

        ctx.fillStyle = rgb(darkCol);
        ctx.beginPath();
        ctx.ellipse(cl.x, cl.y, cl.rx, cl.ry, 0, 0, Math.PI * 2);
        ctx.fill();

        for (const lf of cl.sub) {
          const lx = cl.x + lf.dx;
          const ly = cl.y + lf.dy;
          const col = lf.shade > 0.68 ? hiCol : lf.shade > 0.32 ? midCol : darkCol;
          ctx.fillStyle = rgb(col, 0.92);
          ctx.beginPath();
          ctx.arc(lx, ly, lf.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // Muro bajo perimetral trasero con textura de estuco y remate de cantera
      const wallGrad = ctx.createLinearGradient(0, 322, 0, HORIZON_Y);
      wallGrad.addColorStop(0, rgb(lerpColor([238, 226, 206], [164, 158, 152], rainDark)));
      wallGrad.addColorStop(1, rgb(lerpColor([218, 203, 180], [142, 138, 134], rainDark)));
      ctx.fillStyle = wallGrad;
      ctx.fillRect(250, 322, bounds.x + bounds.w - 250, HORIZON_Y - 322);

      if (this.textures.stucco) {
        ctx.save();
        ctx.fillStyle = this.textures.stucco;
        ctx.fillRect(250, 322, bounds.x + bounds.w - 250, HORIZON_Y - 322);
        ctx.restore();
      }

      // Remate de piedra / moldura superior del muro con bisel y sombra proyectada
      const capGrad = ctx.createLinearGradient(0, 315, 0, 324);
      capGrad.addColorStop(0, rgb(lerpColor([216, 196, 170], [148, 142, 136], rainDark)));
      capGrad.addColorStop(1, rgb(lerpColor([184, 162, 138], [122, 116, 112], rainDark)));
      ctx.fillStyle = capGrad;
      ctx.fillRect(250, 315, bounds.x + bounds.w - 250, 8);
      ctx.fillStyle = "rgba(42, 26, 16, 0.16)";
      ctx.fillRect(250, 323, bounds.x + bounds.w - 250, 4);

      // Juntas discretas en la moldura del muro
      ctx.strokeStyle = "rgba(86, 66, 48, 0.18)";
      ctx.lineWidth = 1;
      for (let mx = 310; mx < 890; mx += 72) {
        ctx.beginPath();
        ctx.moveTo(mx, 315);
        ctx.lineTo(mx, 323);
        ctx.stroke();
      }

      // Jardinera baja / franja de pasto junto al muro trasero
      const grassGrad = ctx.createLinearGradient(0, HORIZON_Y - 10, 0, HORIZON_Y + 2);
      grassGrad.addColorStop(0, rgb(lerpColor([98, 136, 72], [56, 82, 50], rainDark)));
      grassGrad.addColorStop(1, rgb(lerpColor([68, 102, 50], [40, 62, 38], rainDark)));
      ctx.fillStyle = grassGrad;
      ctx.fillRect(250, HORIZON_Y - 9, bounds.x + bounds.w - 250, 11);

      // Pilar derecho del muro
      const pilGrad = ctx.createLinearGradient(892, 262, 960, 262);
      pilGrad.addColorStop(0, rgb(lerpColor([236, 222, 200], [160, 154, 148], rainDark)));
      pilGrad.addColorStop(0.25, rgb(lerpColor([224, 208, 184], [148, 142, 136], rainDark)));
      pilGrad.addColorStop(1, rgb(lerpColor([204, 188, 164], [134, 130, 126], rainDark)));
      ctx.fillStyle = pilGrad;
      ctx.fillRect(894, 262, bounds.x + bounds.w - 894, HORIZON_Y - 262);
      ctx.fillStyle = rgb(lerpColor([196, 174, 148], [128, 122, 118], rainDark));
      ctx.fillRect(888, 254, bounds.x + bounds.w - 888, 9);
      ctx.fillStyle = "rgba(38, 24, 14, 0.16)";
      ctx.fillRect(894, 263, bounds.x + bounds.w - 894, 4);
    }

    _drawPatioFloor(ctx, bounds, p, awningTipX) {
      const rain = this.state.rainIntensity;
      const wetFloor = rain * 0.28;

      // Base de loseta terracota cálida
      const floorGrad = ctx.createLinearGradient(0, HORIZON_Y, 0, bounds.y + bounds.h);
      floorGrad.addColorStop(0, rgb(lerpColor([198, 126, 94], [126, 82, 68], wetFloor)));
      floorGrad.addColorStop(0.55, rgb(lerpColor([184, 112, 82], [112, 72, 58], wetFloor)));
      floorGrad.addColorStop(1, rgb(lerpColor([158, 90, 64], [94, 60, 48], wetFloor)));
      ctx.fillStyle = floorGrad;
      ctx.fillRect(bounds.x, HORIZON_Y, bounds.w, bounds.y + bounds.h - HORIZON_Y);

      ctx.save();
      ctx.beginPath();
      ctx.rect(bounds.x, HORIZON_Y, bounds.w, bounds.y + bounds.h - HORIZON_Y);
      ctx.clip();

      const vpX = 560;
      const vpY = 232;
      const rows = 9;
      const rowY = [];
      for (let r = 0; r <= rows; r++) {
        const t = r / rows;
        const y = HORIZON_Y + Math.pow(t, 1.25) * (SCENE_H - HORIZON_Y + 38);
        rowY.push(y);
      }

      const cols = 15;
      for (let r = 0; r < rows; r++) {
        const yTop = rowY[r];
        const yBot = rowY[r + 1];
        const sTop = (yTop - vpY) / (HORIZON_Y - vpY);
        const sBot = (yBot - vpY) / (HORIZON_Y - vpY);

        for (let c = -4; c < cols; c++) {
          const baseX0 = 180 + c * 74;
          const baseX1 = baseX0 + 74;
          const x0t = vpX + (baseX0 - vpX) * sTop;
          const x1t = vpX + (baseX1 - vpX) * sTop;
          const x0b = vpX + (baseX0 - vpX) * sBot;
          const x1b = vpX + (baseX1 - vpX) * sBot;

          const checker = Math.abs((r * 7 + c * 5) % 6);
          const shade = (checker - 2.5) * 0.028;
          ctx.fillStyle =
            shade >= 0
              ? `rgba(255, 228, 198, ${shade.toFixed(3)})`
              : `rgba(68, 26, 14, ${Math.abs(shade).toFixed(3)})`;
          ctx.beginPath();
          ctx.moveTo(x0t, yTop);
          ctx.lineTo(x1t, yTop);
          ctx.lineTo(x1b, yBot);
          ctx.lineTo(x0b, yBot);
          ctx.closePath();
          ctx.fill();
        }
      }

      if (this.textures.clay) {
        ctx.fillStyle = this.textures.clay;
        ctx.fillRect(bounds.x, HORIZON_Y, bounds.w, bounds.y + bounds.h - HORIZON_Y);
      }

      // Brillo húmedo realista en zona descubierta del patio cuando llueve
      if (rain > 0.04) {
        const dryRightX = p > 0.08 ? awningTipX - 18 : 254;
        const sheen = ctx.createLinearGradient(0, HORIZON_Y, 0, SCENE_H);
        sheen.addColorStop(0, `rgba(182, 206, 228, ${(0.2 * rain).toFixed(3)})`);
        sheen.addColorStop(0.55, `rgba(156, 184, 212, ${(0.12 * rain).toFixed(3)})`);
        sheen.addColorStop(1, `rgba(128, 158, 188, ${(0.06 * rain).toFixed(3)})`);
        ctx.fillStyle = sheen;
        ctx.fillRect(dryRightX, HORIZON_Y, bounds.x + bounds.w - dryRightX, SCENE_H - HORIZON_Y + 20);
      }

      // Líneas de junta de mortero con ligero bisel superior
      ctx.strokeStyle = `rgba(92, 48, 34, ${(0.36 + wetFloor * 0.22).toFixed(3)})`;
      ctx.lineWidth = 1.15;

      for (let r = 0; r <= rows; r++) {
        ctx.beginPath();
        ctx.moveTo(bounds.x, rowY[r]);
        ctx.lineTo(bounds.x + bounds.w, rowY[r]);
        ctx.stroke();
      }

      const sEnd = (SCENE_H + 40 - vpY) / (HORIZON_Y - vpY);
      for (let c = -4; c <= cols; c++) {
        const baseX = 180 + c * 74;
        const xEnd = vpX + (baseX - vpX) * sEnd;
        ctx.beginPath();
        ctx.moveTo(baseX, HORIZON_Y);
        ctx.lineTo(xEnd, SCENE_H + 40);
        ctx.stroke();
      }

      // Oclusión ambiental al pie del muro trasero
      const wallContact = ctx.createLinearGradient(0, HORIZON_Y, 0, HORIZON_Y + 18);
      wallContact.addColorStop(0, "rgba(38, 18, 12, 0.28)");
      wallContact.addColorStop(1, "rgba(38, 18, 12, 0)");
      ctx.fillStyle = wallContact;
      ctx.fillRect(250, HORIZON_Y, bounds.x + bounds.w - 250, 18);

      ctx.restore();
    }

    _drawClotheslineAndPost(ctx, p, awningTipX) {
      // Poste tubular galvanizado con brillo cilíndrico realista
      const postGrad = ctx.createLinearGradient(POST_X - 5, 0, POST_X + 6, 0);
      postGrad.addColorStop(0, "#3b4754");
      postGrad.addColorStop(0.35, "#8d9aa8");
      postGrad.addColorStop(0.62, "#cbd5e1");
      postGrad.addColorStop(1, "#334155");

      // Sombra proyectada del poste en el patio
      const sunFactor = clamp(this.state.luz / 2400, 0.25, 1) * (1 - this.state.rainIntensity * 0.6);
      ctx.fillStyle = `rgba(42, 20, 12, ${(0.24 * sunFactor + 0.08).toFixed(3)})`;
      ctx.beginPath();
      ctx.ellipse(POST_X - 18, 396, 26, 5.5, -0.06, 0, Math.PI * 2);
      ctx.fill();

      // Base de concreto / zapata con volumen
      const baseGrad = ctx.createLinearGradient(POST_X - 12, 383, POST_X + 12, 398);
      baseGrad.addColorStop(0, "#b8b5ae");
      baseGrad.addColorStop(1, "#7b7870");
      ctx.fillStyle = baseGrad;
      roundRectPath(ctx, POST_X - 12, 383, 24, 15, 3);
      ctx.fill();
      ctx.fillStyle = "rgba(30,25,20,0.22)";
      ctx.fillRect(POST_X - 12, 393, 24, 5);

      ctx.fillStyle = postGrad;
      ctx.fillRect(POST_X - 5, 192, 10, 194);

      // Tapón superior y armella metálica
      ctx.fillStyle = "#2b3544";
      roundRectPath(ctx, POST_X - 7, 188, 14, 6, 2);
      ctx.fill();
      ctx.strokeStyle = "#64748b";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(POST_X - 7, LINE_END.y, 4, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(LINE_START.x, LINE_START.y, 4, 0, Math.PI * 2);
      ctx.stroke();

      // Cuerda trenzada del tendedero con sombra suave
      ctx.strokeStyle = "rgba(255,255,255,0.22)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(LINE_START.x, LINE_START.y - 0.8);
      ctx.quadraticCurveTo(
        (LINE_START.x + LINE_END.x) * 0.5,
        (LINE_START.y + LINE_END.y) * 0.5 + LINE_SAG * 2 - 0.8,
        LINE_END.x,
        LINE_END.y - 0.8
      );
      ctx.stroke();

      ctx.strokeStyle = "#4b5563";
      ctx.lineWidth = 2.1;
      ctx.beginPath();
      ctx.moveTo(LINE_START.x, LINE_START.y);
      ctx.quadraticCurveTo(
        (LINE_START.x + LINE_END.x) * 0.5,
        (LINE_START.y + LINE_END.y) * 0.5 + LINE_SAG * 2,
        LINE_END.x,
        LINE_END.y
      );
      ctx.stroke();

      const breezeAmp = 0.042 + this.state.rainIntensity * 0.055;
      const breezeSpeed = 1 + this.state.rainIntensity * 0.65;

      // Sombra tenue de las prendas sobre el patio cuando hace sol y el toldo está recogido
      if (p < 0.5 && sunFactor > 0.25) {
        const clothShadowAlpha = 0.1 * sunFactor * (1 - p * 1.4);
        if (clothShadowAlpha > 0.01) {
          ctx.fillStyle = `rgba(48, 24, 16, ${clothShadowAlpha.toFixed(3)})`;
          for (const g of this.garments) {
            const cx = lerp(LINE_START.x, LINE_END.x, g.t) - 18;
            ctx.beginPath();
            ctx.ellipse(cx, 384, g.w * 0.44, 6.5, 0, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      for (const g of this.garments) {
        const cx = lerp(LINE_START.x, LINE_END.x, g.t);
        const cy = catenaryY(g.t);
        const angle =
          Math.sin(this.elapsed * g.freq * breezeSpeed + g.phase) * breezeAmp +
          Math.sin(this.elapsed * 0.72 + g.phase) * 0.014;

        const covered = p > 0.03 && cx <= awningTipX - 4;
        let wetAmt = this.state.wetness;
        if (this.state.progreso >= 72) {
          wetAmt = 0;
        } else if (this.state.progreso >= 55 && covered) {
          wetAmt *= 0.22;
        }

        this._drawGarment(ctx, g, cx, cy, angle, wetAmt);
      }
    }

    _drawFabricFolds(ctx, x0, y0, w, h, darkCol, hiCol) {
      // Pliegues verticales suaves para sensación de tela real
      const foldGrad = ctx.createLinearGradient(x0, y0, x0 + w, y0);
      foldGrad.addColorStop(0, rgb(darkCol, 0.22));
      foldGrad.addColorStop(0.24, rgb(hiCol, 0.2));
      foldGrad.addColorStop(0.5, rgb(darkCol, 0.14));
      foldGrad.addColorStop(0.76, rgb(hiCol, 0.24));
      foldGrad.addColorStop(1, rgb(darkCol, 0.2));
      ctx.fillStyle = foldGrad;
      ctx.fillRect(x0, y0, w, h);
    }

    _drawGarment(ctx, g, cx, cy, angle, wetAmt) {
      ctx.save();
      ctx.translate(cx, cy);

      const pinOffsets = [-g.w * 0.26, g.w * 0.26];

      ctx.save();
      ctx.rotate(angle);

      const darken = (col) =>
        lerpColor(col, [col[0] * 0.6, col[1] * 0.62, col[2] * 0.66], wetAmt);
      const wave = Math.sin(this.elapsed * 2.1 + g.phase) * (2.0 + wetAmt * 2.0);

      if (g.type === "tshirt_terracotta" || g.type === "tshirt_cream") {
        const isRed = g.type === "tshirt_terracotta";
        const base = darken(isRed ? [196, 72, 62] : [238, 224, 192]);
        const hi = darken(isRed ? [224, 112, 96] : [252, 244, 224]);
        const sh = darken(isRed ? [142, 46, 38] : [188, 170, 138]);

        ctx.save();
        ctx.beginPath();
        ctx.moveTo(-14, 2);
        ctx.lineTo(-27, 13);
        ctx.lineTo(-22, 26);
        ctx.lineTo(-14, 21);
        ctx.lineTo(-15, g.h - 2 + wave * 0.4);
        ctx.quadraticCurveTo(0, g.h + 3 + wave, 15, g.h - 2 - wave * 0.4);
        ctx.lineTo(14, 21);
        ctx.lineTo(22, 26);
        ctx.lineTo(27, 13);
        ctx.lineTo(14, 2);
        ctx.quadraticCurveTo(0, 9, -14, 2);
        ctx.closePath();
        ctx.fillStyle = rgb(base);
        ctx.fill();
        ctx.clip();
        this._drawFabricFolds(ctx, -27, 2, 54, g.h + 6, sh, hi);
        // Sombra suave bajo cuello
        ctx.strokeStyle = rgb(sh, 0.55);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(0, 2, 9, 0.15 * Math.PI, 0.85 * Math.PI);
        ctx.stroke();
        ctx.restore();

        ctx.strokeStyle = rgb(sh, 0.72);
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(-14, 2);
        ctx.lineTo(-27, 13);
        ctx.lineTo(-22, 26);
        ctx.lineTo(-14, 21);
        ctx.lineTo(-15, g.h - 2 + wave * 0.4);
        ctx.quadraticCurveTo(0, g.h + 3 + wave, 15, g.h - 2 - wave * 0.4);
        ctx.lineTo(14, 21);
        ctx.lineTo(22, 26);
        ctx.lineTo(27, 13);
        ctx.lineTo(14, 2);
        ctx.quadraticCurveTo(0, 9, -14, 2);
        ctx.stroke();
      } else if (g.type === "jeans_indigo") {
        const base = darken([54, 84, 128]);
        const hi = darken([88, 120, 166]);
        const sh = darken([32, 52, 86]);

        ctx.save();
        ctx.beginPath();
        ctx.moveTo(-16, 2);
        ctx.lineTo(16, 2);
        ctx.lineTo(19, g.h + wave * 0.45);
        ctx.lineTo(4, g.h + wave * 0.45);
        ctx.lineTo(1, 31);
        ctx.lineTo(-1, 31);
        ctx.lineTo(-4, g.h - wave * 0.4);
        ctx.lineTo(-19, g.h - wave * 0.4);
        ctx.closePath();
        ctx.fillStyle = rgb(base);
        ctx.fill();
        ctx.clip();
        this._drawFabricFolds(ctx, -20, 2, 40, g.h + 6, sh, hi);
        // Desgaste sutil en muslos
        ctx.fillStyle = rgb(hi, 0.18);
        ctx.fillRect(-14, 26, 8, 34);
        ctx.fillRect(6, 26, 8, 34);
        ctx.restore();

        ctx.strokeStyle = rgb(sh, 0.8);
        ctx.lineWidth = 1.3;
        ctx.stroke();

        // Costura ocre clásica de mezclilla y bolsillos
        ctx.strokeStyle = "rgba(218, 174, 108, 0.55)";
        ctx.lineWidth = 0.9;
        ctx.beginPath();
        ctx.moveTo(-15, 9);
        ctx.lineTo(15, 9);
        ctx.moveTo(-12, 11);
        ctx.quadraticCurveTo(-8, 21, -16, 21);
        ctx.moveTo(12, 11);
        ctx.quadraticCurveTo(8, 21, 16, 21);
        ctx.moveTo(0, 9);
        ctx.lineTo(0, 29);
        ctx.stroke();
      } else if (g.type === "towel_sage") {
        const base = darken([76, 134, 122]);
        const hi = darken([112, 168, 156]);
        const stripe = darken([240, 238, 230]);
        const accent = darken([194, 158, 92]);
        const sh = darken([46, 94, 84]);

        ctx.save();
        ctx.beginPath();
        ctx.moveTo(-18, 2);
        ctx.lineTo(18, 2);
        ctx.lineTo(20 + wave * 0.45, g.h);
        ctx.quadraticCurveTo(0, g.h + 3 + wave * 0.5, -18 + wave * 0.3, g.h);
        ctx.closePath();
        ctx.fillStyle = rgb(base);
        ctx.fill();
        ctx.clip();
        this._drawFabricFolds(ctx, -20, 2, 42, g.h + 6, sh, hi);
        ctx.fillStyle = rgb(stripe, 0.92);
        ctx.fillRect(-19, g.h - 20, 40, 8);
        ctx.fillStyle = rgb(accent, 0.85);
        ctx.fillRect(-19, g.h - 23, 40, 2);
        ctx.fillRect(-19, g.h - 11, 40, 2);
        ctx.restore();

        ctx.strokeStyle = rgb(sh, 0.72);
        ctx.lineWidth = 1.2;
        ctx.stroke();
      } else if (g.type === "shirt_sky") {
        const base = darken([118, 158, 194]);
        const hi = darken([162, 198, 228]);
        const sh = darken([74, 108, 144]);

        ctx.save();
        ctx.beginPath();
        ctx.moveTo(-13, 2);
        ctx.lineTo(-26, 14);
        ctx.lineTo(-23, 36);
        ctx.lineTo(-15, 34);
        ctx.lineTo(-15, g.h - 2 + wave * 0.3);
        ctx.quadraticCurveTo(0, g.h + 4 + wave * 0.6, 15, g.h - 2 - wave * 0.3);
        ctx.lineTo(15, 34);
        ctx.lineTo(23, 36);
        ctx.lineTo(26, 14);
        ctx.lineTo(13, 2);
        ctx.closePath();
        ctx.fillStyle = rgb(base);
        ctx.fill();
        ctx.clip();
        this._drawFabricFolds(ctx, -26, 2, 52, g.h + 6, sh, hi);
        ctx.restore();

        ctx.strokeStyle = rgb(sh, 0.75);
        ctx.lineWidth = 1.25;
        ctx.stroke();

        // Cuello, tapeta y botones nacarados
        ctx.fillStyle = rgb(hi);
        ctx.beginPath();
        ctx.moveTo(-11, 2);
        ctx.lineTo(-3, 12);
        ctx.lineTo(-10, 15);
        ctx.closePath();
        ctx.moveTo(11, 2);
        ctx.lineTo(3, 12);
        ctx.lineTo(10, 15);
        ctx.closePath();
        ctx.fill();

        ctx.strokeStyle = rgb(sh, 0.55);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, 10);
        ctx.lineTo(0, g.h - 4);
        ctx.stroke();

        ctx.fillStyle = "#f8fafc";
        for (let b = 0; b < 4; b++) {
          ctx.beginPath();
          ctx.arc(0, 18 + b * 12, 1.35, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // Pinzas de madera con resorte metálico
      for (const px of pinOffsets) {
        ctx.fillStyle = "#c99763";
        roundRectPath(ctx, px - 2.3, -7.5, 4.6, 12.5, 1.2);
        ctx.fill();
        ctx.fillStyle = "#92643a";
        ctx.fillRect(px - 2.3, -2, 4.6, 1.8);
        ctx.fillStyle = "#cbd5e1";
        ctx.fillRect(px - 2.5, -1.6, 5.0, 0.9);
      }

      ctx.restore();
      ctx.restore();
    }

    _drawHouseFacade(ctx, bounds) {
      const rainDark = this.state.rainIntensity * 0.16;
      const leftX = Math.min(0, bounds ? bounds.x : 0);
      const wallSpan = 250 - leftX;

      // Sombra de contacto de la casa sobre las losetas
      const floorSh = ctx.createLinearGradient(0, 390, 0, 416);
      floorSh.addColorStop(0, "rgba(38, 16, 10, 0.34)");
      floorSh.addColorStop(1, "rgba(38, 16, 10, 0)");
      ctx.fillStyle = floorSh;
      ctx.fillRect(leftX, 390, 268 - leftX, 26);

      // Pared principal de estuco crema cálido
      const wallGrad = ctx.createLinearGradient(0, 96, 256, 394);
      wallGrad.addColorStop(0, rgb(lerpColor([244, 235, 218], [188, 182, 174], rainDark)));
      wallGrad.addColorStop(0.65, rgb(lerpColor([234, 222, 200], [176, 171, 162], rainDark)));
      wallGrad.addColorStop(1, rgb(lerpColor([222, 208, 184], [164, 159, 152], rainDark)));
      ctx.fillStyle = wallGrad;
      ctx.fillRect(leftX, 96, wallSpan, 298);

      // Textura de estuco sutil
      if (this.textures.stucco) {
        ctx.save();
        ctx.fillStyle = this.textures.stucco;
        ctx.fillRect(leftX, 96, wallSpan, 258);
        ctx.restore();
      }

      // Arista derecha sombreada de la fachada (profundidad 3D)
      ctx.fillStyle = rgb(lerpColor([206, 190, 166], [150, 145, 138], rainDark));
      ctx.fillRect(250, 96, WALL_RIGHT_X - 250, 298);
      ctx.fillStyle = "rgba(255, 250, 240, 0.28)";
      ctx.fillRect(248.5, 96, 1.5, 298);

      // Bajante pluvial metálico discreto en esquina izquierda de la fachada
      const pipeGrad = ctx.createLinearGradient(8, 0, 18, 0);
      pipeGrad.addColorStop(0, "#6e6860");
      pipeGrad.addColorStop(0.45, "#a8a299");
      pipeGrad.addColorStop(1, "#57524b");
      ctx.fillStyle = "rgba(38, 24, 16, 0.16)";
      ctx.fillRect(18, 102, 4, 286);
      ctx.fillStyle = pipeGrad;
      ctx.fillRect(9, 102, 9, 286);
      // Abrazaderas del bajante
      ctx.fillStyle = "#4b4640";
      ctx.fillRect(7, 166, 13, 4);
      ctx.fillRect(7, 276, 13, 4);

      // Zoclo inferior de piedra natural con bloques sutiles
      const zocloGrad = ctx.createLinearGradient(0, 352, 0, 394);
      zocloGrad.addColorStop(0, rgb(lerpColor([176, 150, 128], [126, 114, 102], rainDark)));
      zocloGrad.addColorStop(1, rgb(lerpColor([148, 122, 102], [104, 94, 84], rainDark)));
      ctx.fillStyle = zocloGrad;
      ctx.fillRect(leftX, 352, wallSpan, 42);
      ctx.fillStyle = rgb(lerpColor([132, 108, 90], [92, 82, 74], rainDark));
      ctx.fillRect(250, 352, 8, 42);

      // Juntas de sillares de piedra en el zoclo
      ctx.strokeStyle = "rgba(68, 48, 36, 0.22)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(leftX, 372);
      ctx.lineTo(250, 372);
      for (let sx = Math.floor(leftX / 44) * 44; sx < 250; sx += 44) {
        ctx.moveTo(sx, 352);
        ctx.lineTo(sx, 372);
        ctx.moveTo(sx + 20, 372);
        ctx.lineTo(sx + 20, 394);
      }
      ctx.stroke();

      // Moldura superior del zoclo
      ctx.fillStyle = rgb(lerpColor([198, 174, 150], [142, 130, 118], rainDark));
      ctx.fillRect(leftX, 349, 258 - leftX, 4);

      // Sombra proyectada bajo el alero
      const eaveShadow = ctx.createLinearGradient(0, 104, 0, 132);
      eaveShadow.addColorStop(0, "rgba(48, 30, 18, 0.34)");
      eaveShadow.addColorStop(1, "rgba(48, 30, 18, 0)");
      ctx.fillStyle = eaveShadow;
      ctx.fillRect(leftX, 104, 258 - leftX, 28);

      // Alero de madera, vigas y canaleta metálica
      ctx.fillStyle = "#5f3b22";
      ctx.fillRect(leftX, 96, 270 - leftX, 10);
      for (let bx = Math.floor(leftX / 52) * 52; bx < 260; bx += 52) {
        ctx.fillStyle = "#482b18";
        ctx.fillRect(bx, 104, 13, 8);
        ctx.fillStyle = "#7a4e30";
        ctx.fillRect(bx + 1, 104, 3, 7);
      }

      // Tejado inclinado con tejas cerámicas de barro
      ctx.fillStyle = rgb(lerpColor([168, 78, 52], [126, 64, 46], rainDark));
      ctx.beginPath();
      ctx.moveTo(leftX, 42);
      ctx.lineTo(246, 42);
      ctx.lineTo(276, 96);
      ctx.lineTo(leftX, 96);
      ctx.closePath();
      ctx.fill();

      for (let tx = Math.floor((leftX - 18) / 17) * 17; tx < 262; tx += 17) {
        const tileG = ctx.createLinearGradient(tx, 44, tx + 16, 96);
        tileG.addColorStop(0, rgb(lerpColor([204, 104, 72], [146, 80, 60], rainDark)));
        tileG.addColorStop(0.55, rgb(lerpColor([176, 82, 54], [128, 66, 48], rainDark)));
        tileG.addColorStop(1, rgb(lerpColor([142, 58, 38], [104, 50, 36], rainDark)));
        ctx.fillStyle = tileG;
        ctx.beginPath();
        ctx.moveTo(tx, 44);
        ctx.lineTo(tx + 14.5, 44);
        ctx.lineTo(tx + 24, 96);
        ctx.lineTo(tx + 9.5, 96);
        ctx.closePath();
        ctx.fill();

        // Brillo curvo en la cresta de cada teja
        ctx.strokeStyle = "rgba(255, 214, 184, 0.24)";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(tx + 4, 45);
        ctx.lineTo(tx + 13, 94);
        ctx.stroke();

        // Boca inferior sombreada de la teja
        ctx.fillStyle = rgb(lerpColor([106, 40, 26], [78, 34, 24], rainDark));
        ctx.beginPath();
        ctx.arc(tx + 16.5, 96, 7.2, Math.PI, 0);
        ctx.fill();
      }

      // Canaleta sutil en el borde del alero
      ctx.fillStyle = "#5c5750";
      ctx.fillRect(leftX, 93, 276 - leftX, 4);
      ctx.fillStyle = "#8a847b";
      ctx.fillRect(leftX, 93, 276 - leftX, 1.3);

      // Puerta francesa de madera con hueco arquitectónico
      const doorX = 36;
      const doorY = 186;
      const doorW = 94;
      const doorH = 204;

      // Escalón de cantera con sombra
      ctx.fillStyle = "rgba(38, 18, 12, 0.22)";
      ctx.fillRect(doorX - 10, 394, doorW + 22, 5);
      ctx.fillStyle = "#c9baa5";
      ctx.fillRect(doorX - 8, 386, doorW + 16, 9);
      ctx.fillStyle = "#e2d6c4";
      ctx.fillRect(doorX - 8, 386, doorW + 16, 2);

      // Sombra de derrame / hueco del marco
      ctx.fillStyle = "rgba(44, 24, 14, 0.22)";
      ctx.fillRect(doorX - 2, doorY - 2, doorW + 5, doorH + 2);

      ctx.fillStyle = "#5f361e";
      roundRectPath(ctx, doorX, doorY, doorW, doorH, 2.5);
      ctx.fill();

      ctx.fillStyle = "#7d4b2d";
      ctx.fillRect(doorX + 6, doorY + 6, doorW - 12, doorH - 10);

      // Cristales de la puerta con profundidad interior cálida + reflejo del cielo
      const glassTop = lerpColor([136, 178, 206], [74, 96, 118], rainDark);
      const glassBot = lerpColor([58, 78, 96], [42, 56, 72], rainDark);
      for (let r = 0; r < 3; r++) {
        for (let col = 0; col < 2; col++) {
          const gx = doorX + 12 + col * 37;
          const gy = doorY + 14 + r * 40;
          const gw = 32;
          const gh = 34;

          const gGrad = ctx.createLinearGradient(gx, gy, gx + gw, gy + gh);
          gGrad.addColorStop(0, rgb(glassTop));
          gGrad.addColorStop(0.55, rgb(glassBot));
          gGrad.addColorStop(1, "rgba(62, 52, 42, 0.92)");
          ctx.fillStyle = gGrad;
          ctx.fillRect(gx, gy, gw, gh);

          // Insinuación de cortina interior cálida
          ctx.fillStyle = "rgba(232, 214, 186, 0.14)";
          ctx.fillRect(gx + 2, gy + 2, 10, gh - 4);

          // Reflejo diagonal nítido en vidrio
          ctx.fillStyle = "rgba(255, 255, 255, 0.2)";
          ctx.beginPath();
          ctx.moveTo(gx + 2, gy);
          ctx.lineTo(gx + 15, gy);
          ctx.lineTo(gx + 2, gy + 20);
          ctx.closePath();
          ctx.fill();
        }
      }

      // Tablero inferior con moldura y manija de bronce
      ctx.fillStyle = "#62381f";
      ctx.fillRect(doorX + 12, doorY + 138, doorW - 24, 50);
      ctx.strokeStyle = "#4a2915";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(doorX + 16, doorY + 143, doorW - 32, 40);

      ctx.fillStyle = "#c99b44";
      roundRectPath(ctx, doorX + doorW - 14, doorY + 114, 5, 16, 2);
      ctx.fill();
      ctx.fillStyle = "#f2d688";
      ctx.fillRect(doorX + doorW - 13, doorY + 116, 1.5, 12);

      // Ventana de madera con derrame y repisa
      const winX = 152;
      const winY = 196;
      const winW = 76;
      const winH = 88;

      ctx.fillStyle = "rgba(38, 22, 12, 0.18)";
      ctx.fillRect(winX - 4, winY + winH + 1, winW + 10, 9);

      ctx.fillStyle = "#633a21";
      roundRectPath(ctx, winX, winY, winW, winH, 2.5);
      ctx.fill();

      const wGlass = ctx.createLinearGradient(winX, winY, winX + winW, winY + winH);
      wGlass.addColorStop(0, rgb(glassTop));
      wGlass.addColorStop(0.6, rgb(glassBot));
      wGlass.addColorStop(1, "rgba(68, 56, 44, 0.9)");
      ctx.fillStyle = wGlass;
      ctx.fillRect(winX + 7, winY + 7, winW - 14, winH - 14);

      // Cortina interior sutil tras el cristal
      ctx.fillStyle = "rgba(238, 222, 198, 0.16)";
      ctx.beginPath();
      ctx.moveTo(winX + 7, winY + 7);
      ctx.lineTo(winX + 26, winY + 7);
      ctx.quadraticCurveTo(winX + 19, winY + 46, winX + 22, winY + winH - 7);
      ctx.lineTo(winX + 7, winY + winH - 7);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = "rgba(255, 255, 255, 0.18)";
      ctx.beginPath();
      ctx.moveTo(winX + 10, winY + 7);
      ctx.lineTo(winX + 34, winY + 7);
      ctx.lineTo(winX + 10, winY + 48);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = "#764628";
      ctx.fillRect(winX + winW * 0.5 - 2.5, winY + 6, 5, winH - 12);
      ctx.fillRect(winX + 6, winY + winH * 0.5 - 2.5, winW - 12, 5);

      ctx.fillStyle = "#522e18";
      roundRectPath(ctx, winX - 5, winY + winH - 3, winW + 10, 7, 2);
      ctx.fill();

      // Foco / lámpara piloto LED montada junto al cassette del toldo
      this._drawWallLedFixture(ctx);
    }

    _drawWallLedFixture(ctx) {
      const cx = 214;
      const cy = 154;
      const bulbX = cx + 1.2;
      const bulbY = cy + 0.8;
      const bulbR = 7.2;

      // Regla del equipo:
      // Rojo -> calor/sol (CONFORT_SOLAR)
      // Azul -> lluvia/humedad (PROTECCION_LLUVIA o lluvia === true)
      // Verde -> normal (SISTEMA_ESTABLE)
      const isRain =
        this.target.lluvia === true || this.target.nodo === "PROTECCION_LLUVIA";
      const isSolarComfort = !isRain && this.target.nodo === "CONFORT_SOLAR";

      let coreColor = "#22c55e";
      let deepColor = "#15803d";
      let glowRgb = [34, 197, 94];
      let hotRgb = [220, 252, 231];

      if (isRain) {
        coreColor = "#3b82f6";
        deepColor = "#1d4ed8";
        glowRgb = [59, 130, 246];
        hotRgb = [219, 234, 254];
      } else if (isSolarComfort) {
        coreColor = "#ef4444";
        deepColor = "#b91c1c";
        glowRgb = [239, 68, 68];
        hotRgb = [254, 226, 226];
      }

      const pulse = 0.93 + 0.07 * Math.sin(this.elapsed * 2.5);

      // Pequeño tubo conduit rígido que conecta la caja del toldo con el foco de pared
      ctx.strokeStyle = "#475569";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(cx + 8, cy - 2);
      ctx.lineTo(CASSETTE_X + 2, cy - 2);
      ctx.lineTo(CASSETTE_X + 2, CASSETTE_Y + 28);
      ctx.stroke();

      // Halo realista proyectado sobre el estuco de la pared
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 106, WALL_RIGHT_X, 245);
      ctx.clip();

      const outerHaloR = 42 * pulse;
      const wallHalo = ctx.createRadialGradient(cx, cy, 4, cx, cy, outerHaloR);
      wallHalo.addColorStop(0, rgb(glowRgb, 0.36));
      wallHalo.addColorStop(0.36, rgb(glowRgb, 0.18));
      wallHalo.addColorStop(0.72, rgb(glowRgb, 0.06));
      wallHalo.addColorStop(1, rgb(glowRgb, 0));
      ctx.fillStyle = wallHalo;
      ctx.beginPath();
      ctx.arc(cx, cy, outerHaloR, 0, Math.PI * 2);
      ctx.fill();

      const nearBounce = ctx.createRadialGradient(cx + 1, cy + 1, 2, cx + 1, cy + 1, 18 * pulse);
      nearBounce.addColorStop(0, rgb(hotRgb, 0.4));
      nearBounce.addColorStop(0.5, rgb(glowRgb, 0.22));
      nearBounce.addColorStop(1, rgb(glowRgb, 0));
      ctx.fillStyle = nearBounce;
      ctx.beginPath();
      ctx.arc(cx + 1, cy + 1, 18 * pulse, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Sombra del aplique
      ctx.fillStyle = "rgba(38, 22, 14, 0.26)";
      ctx.beginPath();
      ctx.ellipse(cx + 2.5, cy + 2.8, 10.6, 11.2, 0, 0, Math.PI * 2);
      ctx.fill();

      // Base metálica circular con tornillos
      const plateGrad = ctx.createLinearGradient(cx - 10, cy - 11, cx + 10, cy + 11);
      plateGrad.addColorStop(0, "#94a3b8");
      plateGrad.addColorStop(0.45, "#475569");
      plateGrad.addColorStop(1, "#1e293b");
      ctx.fillStyle = plateGrad;
      ctx.beginPath();
      ctx.ellipse(cx - 1.2, cy - 0.5, 10.2, 11, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#1e293b";
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = "#cbd5e1";
      for (const syOff of [-8.2, 8.2]) {
        ctx.beginPath();
        ctx.arc(cx - 1.2, cy - 0.5 + syOff, 0.9, 0, Math.PI * 2);
        ctx.fill();
      }

      // Portalámparas roscado
      const collarGrad = ctx.createLinearGradient(cx - 8, cy - 8, cx + 8, cy + 8);
      collarGrad.addColorStop(0, "#cbd5e1");
      collarGrad.addColorStop(0.5, "#64748b");
      collarGrad.addColorStop(1, "#334155");
      ctx.fillStyle = collarGrad;
      ctx.beginPath();
      ctx.arc(bulbX - 0.8, bulbY - 0.4, 8.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#1e293b";
      ctx.lineWidth = 0.9;
      ctx.stroke();

      ctx.fillStyle = "rgba(15, 23, 42, 0.35)";
      ctx.beginPath();
      ctx.arc(bulbX, bulbY, bulbR, 0, Math.PI * 2);
      ctx.fill();

      // Domo de vidrio translúcido
      const glassGrad = ctx.createRadialGradient(
        bulbX - 2.1,
        bulbY - 2.1,
        0.8,
        bulbX,
        bulbY,
        bulbR
      );
      glassGrad.addColorStop(0, rgb(hotRgb, 0.96));
      glassGrad.addColorStop(0.32, coreColor);
      glassGrad.addColorStop(0.82, deepColor);
      glassGrad.addColorStop(1, "rgba(15, 23, 42, 0.48)");

      ctx.save();
      ctx.globalAlpha = 0.92;
      ctx.fillStyle = glassGrad;
      ctx.beginPath();
      ctx.arc(bulbX, bulbY, bulbR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      ctx.strokeStyle = "rgba(255, 255, 255, 0.4)";
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.arc(bulbX, bulbY, bulbR - 0.3, 0, Math.PI * 2);
      ctx.stroke();

      const innerCore = ctx.createRadialGradient(bulbX, bulbY + 0.2, 0.2, bulbX, bulbY + 0.2, 4.6);
      innerCore.addColorStop(0, "rgba(255, 255, 255, 0.98)");
      innerCore.addColorStop(0.35, rgb(hotRgb, 0.92));
      innerCore.addColorStop(0.75, rgb(glowRgb, 0.45));
      innerCore.addColorStop(1, rgb(glowRgb, 0));
      ctx.fillStyle = innerCore;
      ctx.beginPath();
      ctx.arc(bulbX, bulbY + 0.2, 4.6, 0, Math.PI * 2);
      ctx.fill();

      // Reflejo especular sobre el vidrio
      ctx.save();
      ctx.translate(bulbX - 2.3, bulbY - 2.4);
      ctx.rotate(-0.62);
      ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
      ctx.beginPath();
      ctx.ellipse(0, 0, 2.2, 1.05, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      ctx.fillStyle = "rgba(255, 255, 255, 0.65)";
      ctx.beginPath();
      ctx.arc(bulbX + 2.5, bulbY + 2.6, 0.85, 0, Math.PI * 2);
      ctx.fill();
    }

    _drawAwningShadow(ctx, p, tipX, tipY) {
      if (p <= 0.02) return;

      const sunFactor =
        clamp(this.state.luz / 2400, 0.25, 1) * (1 - this.state.rainIntensity * 0.52);
      const wallAlpha = (0.14 + 0.14 * sunFactor) * smoothstep(0, 0.25, p);
      const patioAlpha = (0.12 + 0.18 * sunFactor) * smoothstep(0.05, 0.4, p);

      ctx.fillStyle = `rgba(28, 18, 16, ${wallAlpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.moveTo(232, 148);
      ctx.lineTo(258, 142);
      ctx.lineTo(258, 142 + 94 * p);
      ctx.lineTo(232, 148 + 70 * p);
      ctx.closePath();
      ctx.fill();

      const floorDrop = 16 * p;
      const shadowGrad = ctx.createLinearGradient(0, AWNING_START_Y, 0, 448);
      shadowGrad.addColorStop(0, `rgba(22, 24, 34, ${(patioAlpha * 0.82).toFixed(3)})`);
      shadowGrad.addColorStop(0.6, `rgba(28, 22, 26, ${(patioAlpha * 0.6).toFixed(3)})`);
      shadowGrad.addColorStop(1, `rgba(34, 20, 16, ${(patioAlpha * 0.88).toFixed(3)})`);

      ctx.fillStyle = shadowGrad;
      ctx.beginPath();
      ctx.moveTo(AWNING_START_X, AWNING_START_Y + 12);
      ctx.lineTo(tipX, tipY + 12);
      ctx.lineTo(tipX - 22, 434 + floorDrop);
      ctx.lineTo(AWNING_START_X, 410);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = `rgba(36, 18, 14, ${(patioAlpha * 0.68).toFixed(3)})`;
      ctx.beginPath();
      ctx.moveTo(AWNING_START_X, HORIZON_Y + 5);
      ctx.lineTo(tipX - 8, HORIZON_Y + 5);
      ctx.lineTo(tipX - 28, 434 + floorDrop);
      ctx.lineTo(AWNING_START_X, 412);
      ctx.closePath();
      ctx.fill();
    }

    _drawBougainvilleaPots(ctx) {
      this._drawSinglePlanter(ctx, 20, 386, 0.82, false);
      this._drawSinglePlanter(ctx, 842, 384, 1.05, true);
    }

    _drawSinglePlanter(ctx, x, y, scale, largeBranch) {
      const rainDark = this.state.rainIntensity * 0.16;
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(scale, scale);

      ctx.fillStyle = "rgba(38, 18, 12, 0.3)";
      ctx.beginPath();
      ctx.ellipse(2, 22, 25, 6.2, 0, 0, Math.PI * 2);
      ctx.fill();

      const potGrad = ctx.createLinearGradient(-18, -12, 18, 22);
      potGrad.addColorStop(0, rgb(lerpColor([206, 112, 72], [150, 82, 54], rainDark)));
      potGrad.addColorStop(0.55, rgb(lerpColor([176, 86, 50], [128, 68, 44], rainDark)));
      potGrad.addColorStop(1, rgb(lerpColor([136, 62, 34], [98, 48, 30], rainDark)));
      ctx.fillStyle = potGrad;
      ctx.beginPath();
      ctx.moveTo(-18, -12);
      ctx.lineTo(18, -12);
      ctx.lineTo(13, 21);
      ctx.lineTo(-13, 21);
      ctx.closePath();
      ctx.fill();

      // Sombra bajo el labio de la maceta
      ctx.fillStyle = "rgba(52, 22, 12, 0.24)";
      ctx.fillRect(-17.5, -10.5, 35, 3.2);

      ctx.fillStyle = rgb(lerpColor([198, 102, 62], [142, 74, 48], rainDark));
      roundRectPath(ctx, -20, -17, 40, 7, 2.5);
      ctx.fill();

      const sway = Math.sin(this.elapsed * 1.35 + x) * (1.1 + this.state.rainIntensity * 1.5);
      const leafClusters = largeBranch
        ? [
            { cx: -14, cy: -28, r: 15 },
            { cx: 10, cy: -30, r: 16 },
            { cx: -2, cy: -42, r: 17 },
            { cx: 18, cy: -48, r: 14 },
            { cx: -18, cy: -46, r: 13 },
          ]
        : [
            { cx: -10, cy: -26, r: 13 },
            { cx: 10, cy: -27, r: 14 },
            { cx: 0, cy: -38, r: 15 },
          ];

      for (const lf of leafClusters) {
        ctx.fillStyle = rgb(lerpColor([48, 108, 56], [36, 76, 44], rainDark));
        ctx.beginPath();
        ctx.arc(lf.cx + sway * 0.5, lf.cy, lf.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = rgb(lerpColor([76, 142, 78], [50, 96, 56], rainDark), 0.72);
        ctx.beginPath();
        ctx.arc(lf.cx + 3 + sway * 0.5, lf.cy - 3, lf.r * 0.58, 0, Math.PI * 2);
        ctx.fill();
      }

      const blossoms = largeBranch
        ? [
            [-16, -34, 4.4],
            [-6, -48, 4.8],
            [8, -38, 4.6],
            [20, -52, 4.2],
            [-18, -50, 4.0],
            [2, -26, 3.8],
            [16, -30, 4.0],
            [-2, -58, 3.8],
          ]
        : [
            [-11, -32, 4.0],
            [2, -44, 4.4],
            [12, -33, 4.0],
            [-3, -24, 3.6],
          ];

      for (let i = 0; i < blossoms.length; i++) {
        const [bx, by, br] = blossoms[i];
        const fl = i % 2 === 0 ? [206, 42, 108] : [232, 82, 138];
        ctx.fillStyle = rgb(lerpColor(fl, [156, 36, 86], rainDark));
        ctx.beginPath();
        ctx.arc(bx + sway * 0.7, by, br, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "rgba(255, 228, 240, 0.75)";
        ctx.beginPath();
        ctx.arc(bx + sway * 0.7, by, 1.2, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();
    }

    _drawRetractableAwning(ctx, p, tipX, tipY) {
      this._drawArticulatedArm(ctx, p, tipX, tipY, true);
      this._drawArticulatedArm(ctx, p, tipX, tipY, false);

      if (p > 0.015) {
        this._drawAwningFabric(ctx, p, tipX, tipY);
      }

      this._drawCassetteAndRoller(ctx, p);
    }

    _drawArticulatedArm(ctx, p, tipX, tipY, isBackArm) {
      const sx = isBackArm ? 250 : 256;
      const sy = isBackArm ? 140 : 146;
      const wx = tipX - (isBackArm ? 16 : 8);
      const wy = tipY + (isBackArm ? 5 : 10);

      const reachX = Math.max(8, wx - sx);
      const maxSpan = AWNING_MAX_X - 8 - 256;
      const frac = clamp(reachX / maxSpan, 0, 1);

      const elbowX = sx + reachX * 0.48 + (1 - frac) * 18;
      const elbowDrop = 12 + Math.sin(frac * Math.PI * 0.85) * 32;
      const elbowY = lerp(sy, wy, 0.48) + elbowDrop;

      const metalMain = isBackArm ? "#94a3b8" : "#d0d8e2";
      const metalDark = isBackArm ? "#475569" : "#5e6d80";
      const metalHi = isBackArm ? "#cbd5e1" : "#f1f5f9";

      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      ctx.strokeStyle = metalDark;
      ctx.lineWidth = isBackArm ? 6 : 8.2;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(elbowX, elbowY);
      ctx.stroke();

      ctx.strokeStyle = metalMain;
      ctx.lineWidth = isBackArm ? 4 : 5.4;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(elbowX, elbowY);
      ctx.stroke();

      ctx.strokeStyle = metalDark;
      ctx.lineWidth = isBackArm ? 5 : 6.8;
      ctx.beginPath();
      ctx.moveTo(elbowX, elbowY);
      ctx.lineTo(wx, wy);
      ctx.stroke();

      ctx.strokeStyle = metalHi;
      ctx.lineWidth = isBackArm ? 3.2 : 4.2;
      ctx.beginPath();
      ctx.moveTo(elbowX, elbowY);
      ctx.lineTo(wx, wy);
      ctx.stroke();

      const joints = [
        [sx, sy, isBackArm ? 3.4 : 4.4],
        [elbowX, elbowY, isBackArm ? 4.2 : 5.8],
        [wx, wy, isBackArm ? 3.2 : 4.2],
      ];
      for (const [jx, jy, jr] of joints) {
        ctx.fillStyle = "#334155";
        ctx.beginPath();
        ctx.arc(jx, jy, jr, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#e2e8f0";
        ctx.beginPath();
        ctx.arc(jx, jy, jr * 0.46, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    _drawAwningFabric(ctx, p, tipX, tipY) {
      const startTopX = AWNING_START_X;
      const startTopY = AWNING_START_Y - 5;
      const startBotX = AWNING_START_X;
      const startBotY = AWNING_START_Y + 8;

      const endTopX = tipX;
      const endTopY = tipY - 5;
      const endBotX = tipX;
      const endBotY = tipY + 8;
      const midX = (startTopX + endTopX) * 0.5;
      const sag = p * 3.5;

      // Cara inferior visible con ligero espesor arquitectónico
      ctx.fillStyle = "rgba(18, 32, 56, 0.42)";
      ctx.beginPath();
      ctx.moveTo(startBotX, startBotY);
      ctx.quadraticCurveTo(midX, (startBotY + endBotY) * 0.5 + sag + 2, endBotX, endBotY + 1.5);
      ctx.lineTo(endBotX - 2, endBotY - 1);
      ctx.lineTo(startBotX, startBotY - 2);
      ctx.closePath();
      ctx.fill();

      // Polígono principal de la lona con ligera tensión catenaria
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(startTopX, startTopY);
      ctx.quadraticCurveTo(midX, (startTopY + endTopY) * 0.5 + sag, endTopX, endTopY);
      ctx.lineTo(endBotX, endBotY);
      ctx.quadraticCurveTo(midX, (startBotY + endBotY) * 0.5 + sag, startBotX, startBotY);
      ctx.closePath();
      ctx.clip();

      ctx.fillStyle = "#f2efe8";
      ctx.fillRect(
        startTopX - 4,
        startTopY - 4,
        endTopX - startTopX + 12,
        endBotY - startTopY + 18
      );

      // Rayas azul marino arquitectónico + costura fina entre franjas
      const stripeW = 24;
      const span = endTopX - startTopX;
      for (let dist = 0; dist <= span + stripeW * 2; dist += stripeW * 2) {
        const xFront = endTopX - dist;
        const xBack = xFront - stripeW;

        ctx.fillStyle = "#1d3a5f";
        ctx.beginPath();
        ctx.moveTo(xBack + 5, startTopY - 2);
        ctx.lineTo(xFront + 5, startTopY - 2);
        ctx.lineTo(xFront - 5, endBotY + 6);
        ctx.lineTo(xBack - 5, endBotY + 6);
        ctx.closePath();
        ctx.fill();

        // Línea de costura sutil
        ctx.strokeStyle = "rgba(15, 23, 42, 0.16)";
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(xFront + 5, startTopY - 2);
        ctx.lineTo(xFront - 5, endBotY + 6);
        ctx.stroke();
      }

      if (this.textures.canvasWeave) {
        ctx.fillStyle = this.textures.canvasWeave;
        ctx.fillRect(
          startTopX - 4,
          startTopY - 4,
          span + 12,
          endBotY - startTopY + 18
        );
      }

      const fabricShade = ctx.createLinearGradient(0, startTopY, 0, endBotY + 4);
      fabricShade.addColorStop(0, "rgba(255, 252, 244, 0.22)");
      fabricShade.addColorStop(0.5, "rgba(15, 23, 42, 0.03)");
      fabricShade.addColorStop(1, "rgba(15, 23, 42, 0.26)");
      ctx.fillStyle = fabricShade;
      ctx.fillRect(
        startTopX - 4,
        startTopY - 4,
        span + 12,
        endBotY - startTopY + 18
      );
      ctx.restore();

      // Faldón festoneado con ligero movimiento por viento
      const valanceW = Math.min(36, 8 + p * 28);
      const valanceH = 16;
      const vx0 = endBotX - valanceW;
      const vy0 = endBotY;
      const scallopCount = 3;
      const stepW = valanceW / scallopCount;
      const flutter = Math.sin(this.elapsed * 3.1) * (0.6 + this.state.rainIntensity * 1.4);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(vx0, vy0 - 1);
      ctx.lineTo(endBotX, vy0 - 1);
      ctx.lineTo(endBotX + flutter * 0.4, vy0 + valanceH - 4);
      for (let i = scallopCount - 1; i >= 0; i--) {
        const sx1 = vx0 + (i + 1) * stepW + flutter * 0.4;
        const sx0 = vx0 + i * stepW + flutter * 0.25;
        const smid = (sx0 + sx1) * 0.5;
        ctx.quadraticCurveTo(smid, vy0 + valanceH + 4, sx0, vy0 + valanceH - 4);
      }
      ctx.closePath();
      ctx.clip();

      for (let i = 0; i < scallopCount; i++) {
        const sx = vx0 + i * stepW;
        ctx.fillStyle = i % 2 === 0 ? "#183152" : "#f2efe8";
        ctx.fillRect(sx - 2, vy0 - 2, stepW + 4, valanceH + 10);
      }
      ctx.fillStyle = "rgba(15, 23, 42, 0.16)";
      ctx.fillRect(vx0 - 2, vy0 - 1, valanceW + 4, 5);
      ctx.restore();

      ctx.strokeStyle = "#f8f7f3";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(vx0 + flutter * 0.25, vy0 + valanceH - 4);
      for (let i = 0; i < scallopCount; i++) {
        const sx0 = vx0 + i * stepW + flutter * 0.25;
        const sx1 = vx0 + (i + 1) * stepW + flutter * 0.4;
        const smid = (sx0 + sx1) * 0.5;
        ctx.quadraticCurveTo(smid, vy0 + valanceH + 4, sx1, vy0 + valanceH - 4);
      }
      ctx.stroke();

      // Barra frontal de aluminio lacado
      const barGrad = ctx.createLinearGradient(endBotX - 9, endTopY - 1, endBotX + 4, endTopY + 14);
      barGrad.addColorStop(0, "#ffffff");
      barGrad.addColorStop(0.55, "#e2e8f0");
      barGrad.addColorStop(1, "#94a3b8");
      ctx.fillStyle = barGrad;
      roundRectPath(ctx, endBotX - 9, endTopY - 1, 13, 15, 4);
      ctx.fill();
      ctx.strokeStyle = "#64748b";
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    _drawCassetteAndRoller(ctx, p) {
      const cx = CASSETTE_X;
      const cy = CASSETTE_Y;
      const cw = 32;
      const ch = 34;

      // Sombra de contacto del cassette en la fachada
      ctx.fillStyle = "rgba(42, 24, 14, 0.22)";
      roundRectPath(ctx, cx + 2, cy + 4, cw, ch, 7);
      ctx.fill();

      // Soportes de montaje con pernos
      ctx.fillStyle = "#526071";
      ctx.fillRect(cx - 5, cy + 5, 7, 24);
      ctx.fillStyle = "#cbd5e1";
      ctx.beginPath();
      ctx.arc(cx - 2, cy + 10, 1.2, 0, Math.PI * 2);
      ctx.arc(cx - 2, cy + 24, 1.2, 0, Math.PI * 2);
      ctx.fill();

      // Caja/cassette de aluminio lacado
      const boxGrad = ctx.createLinearGradient(cx, cy, cx + cw, cy + ch);
      boxGrad.addColorStop(0, "#ffffff");
      boxGrad.addColorStop(0.6, "#eef2f6");
      boxGrad.addColorStop(1, "#cbd5e1");
      ctx.fillStyle = boxGrad;
      roundRectPath(ctx, cx, cy, cw, ch, 7);
      ctx.fill();

      ctx.strokeStyle = "#8896a8";
      ctx.lineWidth = 1.3;
      ctx.stroke();

      // Abertura de salida de la lona
      ctx.fillStyle = "#334155";
      roundRectPath(ctx, cx + cw - 7, cy + 7, 7, 16, 2);
      ctx.fill();

      // Rodillo giratorio visible
      const rx = cx + 13;
      const ry = cy + 17;
      const rollRadius = 8.5 - p * 2.2;

      ctx.fillStyle = "#1e293b";
      ctx.beginPath();
      ctx.arc(rx, ry, 10.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "#1d3a5f";
      ctx.beginPath();
      ctx.arc(rx, ry, Math.max(4.5, rollRadius), 0, Math.PI * 2);
      ctx.fill();

      ctx.save();
      ctx.translate(rx, ry);
      ctx.rotate(this.rollerAngle);

      ctx.strokeStyle = "#f8fafc";
      ctx.lineWidth = 1.7;
      for (let i = 0; i < 4; i++) {
        const a = (i * Math.PI) / 2;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 2.2, Math.sin(a) * 2.2);
        ctx.lineTo(
          Math.cos(a) * Math.max(4.4, rollRadius - 0.5),
          Math.sin(a) * Math.max(4.4, rollRadius - 0.5)
        );
        ctx.stroke();
      }

      ctx.fillStyle = "#cbd5e1";
      ctx.beginPath();
      ctx.arc(0, 0, 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#475569";
      ctx.beginPath();
      ctx.arc(0, 0, 1.3, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    _drawRainAndSplashes(ctx) {
      const rain = this.state.rainIntensity;
      if (
        rain <= 0.02 &&
        this.splashes.length === 0 &&
        this.rings.length === 0 &&
        this.edgeDrips.length === 0
      ) {
        return;
      }

      if (rain > 0.02) {
        ctx.save();
        ctx.lineCap = "round";
        for (const d of this.drops) {
          const speedMag = Math.hypot(d.vx, d.vy);
          const dx = (d.vx / speedMag) * d.len;
          const dy = (d.vy / speedMag) * d.len;

          ctx.lineWidth = d.depth > 0.8 ? 1.4 : 0.95;
          ctx.strokeStyle = `rgba(216, 236, 252, ${(d.alpha * rain).toFixed(3)})`;
          ctx.beginPath();
          ctx.moveTo(d.x - dx, d.y - dy);
          ctx.lineTo(d.x, d.y);
          ctx.stroke();
        }
        ctx.restore();
      }

      // Escurrimiento de gotas desde el borde del toldo
      for (const dr of this.edgeDrips) {
        ctx.fillStyle = "rgba(214, 238, 255, 0.78)";
        ctx.beginPath();
        ctx.ellipse(dr.x, dr.y, 1.4, 3.2, 0.12, 0, Math.PI * 2);
        ctx.fill();
      }

      for (const sp of this.splashes) {
        const alpha = (1 - sp.life / sp.maxLife) * 0.82;
        ctx.fillStyle = `rgba(226, 244, 255, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, sp.size, 0, Math.PI * 2);
        ctx.fill();
      }

      for (const rg of this.rings) {
        const alpha = (1 - rg.life / rg.maxLife) * 0.5;
        ctx.strokeStyle = `rgba(218, 240, 255, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 1.05;
        ctx.beginPath();
        ctx.ellipse(rg.x, rg.y, rg.r, rg.r * 0.34, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    _drawAtmosphericGrade(ctx, bounds) {
      const lowLight = smoothstep(500, 0, this.state.luz) * (1 - this.state.rainIntensity);
      if (lowLight > 0.01) {
        ctx.fillStyle = `rgba(20, 30, 52, ${(lowLight * 0.18).toFixed(3)})`;
        ctx.fillRect(bounds.x, bounds.y, bounds.w, bounds.h);
      }

      if (this.state.sunHeatIntensity > 0.02) {
        ctx.fillStyle = `rgba(255, 214, 128, ${(this.state.sunHeatIntensity * 0.06).toFixed(3)})`;
        ctx.fillRect(bounds.x, bounds.y, bounds.w, bounds.h);
      }
    }
  }

  global.EscenaToldo = EscenaToldo;
})(typeof window !== "undefined" ? window : globalThis);
