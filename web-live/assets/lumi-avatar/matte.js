(function () {
  'use strict';

  function create(canvas) {
    var gl = canvas.getContext('webgl', {
      alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: false
    });
    if (!gl) return null;

    function shader(kind, source) {
      var part = gl.createShader(kind);
      gl.shaderSource(part, source);
      gl.compileShader(part);
      if (!gl.getShaderParameter(part, gl.COMPILE_STATUS)) throw new Error('Lumi portrait shader');
      return part;
    }

    var program = gl.createProgram();
    var vertex = shader(gl.VERTEX_SHADER,
      'attribute vec2 point; varying vec2 uv; void main(){gl_Position=vec4(point,0.,1.);uv=vec2(.5+.5*point.x,.5-.5*point.y);}'
    );
    // 支持单视频直出（uMix=0）与双视频无闪烁 Alpha 叠化（0 < uMix < 1）
    var fragment = shader(gl.FRAGMENT_SHADER, [
      '#ifdef GL_FRAGMENT_PRECISION_HIGH',
      'precision highp float;',
      '#else',
      'precision mediump float;',
      '#endif',
      'varying vec2 uv;',
      'uniform sampler2D frameA;',
      'uniform sampler2D frameB;',
      'uniform float halfTexelA;',
      'uniform float splitA;',
      'uniform float halfTexelB;',
      'uniform float splitB;',
      'uniform float uMix;',
      'vec4 sampleMatte(sampler2D tex, float ht, float sp) {',
      '  vec3 color = texture2D(tex, vec2(uv.x, mix(ht, sp - ht, uv.y))).rgb;',
      '  float matte = texture2D(tex, vec2(uv.x, mix(sp + ht, 1. - ht, uv.y))).r;',
      '  float blackLine = mix(sp, 1., .04);',
      '  float dark = min(texture2D(tex, vec2(.016, blackLine)).r, texture2D(tex, vec2(.984, blackLine)).r);',
      '  float whiteLine = mix(sp, 1., .742);',
      '  float light = texture2D(tex, vec2(.50, whiteLine)).r;',
      '  float span = sp < .6 ? (1. - 2. * dark - .018) : (light - dark - .020);',
      '  float opacity = clamp((matte - dark - .010) / max(span, .80), 0., 1.);',
      '  return vec4(color, opacity);',
      '}',
      'void main() {',
      '  vec4 a = sampleMatte(frameA, halfTexelA, splitA);',
      '  if (uMix <= 0.001) { gl_FragColor = a; return; }',
      '  vec4 b = sampleMatte(frameB, halfTexelB, splitB);',
      '  if (uMix >= 0.999) { gl_FragColor = b; return; }',
      '  float wA = a.a * (1.0 - uMix);',
      '  float wB = b.a * uMix;',
      '  float outA = wA + wB;',
      '  vec3 outC = outA > 0.001 ? (a.rgb * wA + b.rgb * wB) / outA : mix(a.rgb, b.rgb, uMix);',
      '  gl_FragColor = vec4(outC, clamp(outA, 0.0, 1.0));',
      '}'
    ].join('\n'));
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Lumi portrait renderer');

    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, 'frameA'), 0);
    gl.uniform1i(gl.getUniformLocation(program, 'frameB'), 1);

    var points = gl.createBuffer();
    var point = gl.getAttribLocation(program, 'point');
    gl.bindBuffer(gl.ARRAY_BUFFER, points);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(point);
    gl.vertexAttribPointer(point, 2, gl.FLOAT, false, 0, 0);

    function makeTex(unit) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      var tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      return { tex: tex, w: 0, h: 0, v: null, ct: -1 };
    }
    var texA = makeTex(0);
    var texB = makeTex(1);

    var locHtA = gl.getUniformLocation(program, 'halfTexelA');
    var locSpA = gl.getUniformLocation(program, 'splitA');
    var locHtB = gl.getUniformLocation(program, 'halfTexelB');
    var locSpB = gl.getUniformLocation(program, 'splitB');
    var locMix = gl.getUniformLocation(program, 'uMix');
    gl.viewport(0, 0, canvas.width, canvas.height);
    var lastErr = '';

    function upload(unit, slot, video, locHt, locSp) {
      var width = video.videoWidth;
      var height = video.videoHeight;
      var ratio = width / height;
      var fullAlpha = Math.abs(ratio - 0.375) < 0.016;
      if (gl.isContextLost()) { lastErr = 'gl_lost'; return false; }
      if (!height || !width) { lastErr = 'zero_dim'; return false; }
      if (!fullAlpha && Math.abs(ratio - 0.5) > 0.016) { lastErr = 'ratio_' + width + 'x' + height; return false; }
      var ct = video.currentTime;
      // 同一视频帧（24/30fps 视频在 60/120Hz 屏幕下重复 rAF）不重复搬运纹理，消除叠化与播音期 GPU 带宽卡顿
      if (width === slot.w && height === slot.h && video === slot.v && ct === slot.ct) {
        return true;
      }
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, slot.tex);
      if (width !== slot.w || height !== slot.h) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        gl.uniform1f(locHt, 0.5 / height);
        gl.uniform1f(locSp, fullAlpha ? 0.5 : 2 / 3);
        slot.w = width;
        slot.h = height;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
      }
      slot.v = video;
      slot.ct = ct;
      return true;
    }

    return {
      draw: function (video) {
        try {
          if (!upload(0, texA, video, locHtA, locSpA)) return false;
          gl.uniform1f(locMix, 0.0);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          return true;
        } catch (error) {
          lastErr = String((error && (error.name || error.message)) || error).slice(0, 36);
          return false;
        }
      },
      drawBlend: function (videoA, videoB, mixVal) {
        try {
          var t = Math.max(0, Math.min(1, Number(mixVal) || 0));
          if (!upload(0, texA, videoA, locHtA, locSpA)) return false;
          if (!upload(1, texB, videoB, locHtB, locSpB)) return false;
          gl.uniform1f(locMix, t);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          return true;
        } catch (error) {
          lastErr = String((error && (error.name || error.message)) || error).slice(0, 36);
          return false;
        }
      },
      lastError: function () { return lastErr; },
      clear: function () {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
    };
  }

  window.LumiAvatarMatte = { create: create };
}());
