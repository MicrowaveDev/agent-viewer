(function installExportCleaner(root) {
  function utf8Bytes(value) {
    const text = String(value || "");
    if (typeof Buffer !== "undefined") return Buffer.byteLength(text, "utf8");
    return new TextEncoder().encode(text).byteLength;
  }

  function redactClaimTokens(text) {
    return text.replace(/(\bclaim[_-]?token\b[\\'"]*\s*[:=]\s*[\\'"]*)([\w.+/=-]+)/gi, '$1[redacted]');
  }

  function sanitizeEvent(value, seen = new Set()) {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (!Array.isArray(value)) delete value.encrypted_content;
    for (const [key, child] of Object.entries(value)) {
      if (/^claim[_-]?token$/i.test(key) && child != null) value[key] = "[redacted]";
      else if (typeof child === "string") value[key] = redactClaimTokens(child);
      else if (Array.isArray(child) && child.length && child.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
        // Grok terminal results can mirror text as UTF-8 byte arrays.
        const text = new TextDecoder().decode(Uint8Array.from(child));
        const safe = redactClaimTokens(text);
        if (safe !== text) value[key] = Array.from(new TextEncoder().encode(safe));
      } else sanitizeEvent(child, seen);
    }
  }

  function keepCorrelationMetadata(value) {
    if (!value || typeof value !== "object") return undefined;
    const correlationKeys = new Set(["call_id", "session_id", "thread_id", "parent_thread_id", "turn_id", "task_id"]);
    const result = {};
    for (const [key, child] of Object.entries(value)) {
      if (correlationKeys.has(key) && child !== undefined && child !== null) result[key] = child;
      else if (child && typeof child === "object") {
        const nested = keepCorrelationMetadata(child);
        if (nested && Object.keys(nested).length) result[key] = nested;
      }
    }
    return result;
  }

  function redactGeneratedImagePayload(payload) {
    if (!payload || !String(payload.type || "").startsWith("image_generation_")) return;
    if (typeof payload.result === "string" && payload.result.length > 0) {
      payload.result_bytes = utf8Bytes(payload.result);
      payload.result = "[redacted generated image base64]";
    }
  }

  function cleanForCopy(content) {
    if (!content) return "";
    return content
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          const evt = JSON.parse(line);
          sanitizeEvent(evt);
          const payload = evt.payload;
          if (!payload) return JSON.stringify(evt);

          if (["token_count", "agent_message", "agent_reasoning"].includes(payload.type)) return null;
          redactGeneratedImagePayload(payload);


          if (evt.type === "session_meta") {
            evt.payload = {
              id: payload.id,
              originator: payload.originator,
              cli_version: payload.cli_version,
              model_provider: payload.model_provider,
              cwd: payload.cwd,
              thread_source: payload.thread_source,
              parent_thread_id: payload.parent_thread_id,
              source: keepCorrelationMetadata(payload.source),
              git: payload.git ? { branch: payload.git.branch } : undefined,
            };
            return JSON.stringify(evt);
          }

          if (evt.type === "turn_context") {
            evt.payload = {
              model: payload.model,
              effort: payload.effort,
              session_id: payload.session_id,
              thread_id: payload.thread_id,
              parent_thread_id: payload.parent_thread_id,
              turn_id: payload.turn_id,
              task_id: payload.task_id,
            };
            return JSON.stringify(evt);
          }

          if (payload.type === "task_started") {
            delete payload.model_context_window;
            delete payload.collaboration_mode_kind;
          }

          return JSON.stringify(evt);
        } catch {
          return redactClaimTokens(line);
        }
      })
      .filter(Boolean)
      .join("\n");
  }

  root.AgentViewerExportCleaner = { cleanForCopy, redactGeneratedImagePayload, redactClaimTokens };
})(globalThis);
