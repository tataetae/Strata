const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? "—").replace(/[&<>'"]/g, (character) => ({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;",'"':"&quot;"}[character]));
const stateAliases = {
  healthy: "healthy", ok: "healthy", running: "healthy", active: "healthy", current: "healthy", passed: "healthy",
  unhealthy: "unhealthy", degraded: "unhealthy", warning: "unhealthy", watch: "unhealthy", stale: "unhealthy", unknown: "unhealthy",
  disabled: "disabled", retired: "disabled", paused: "disabled", inactive: "disabled",
  danger: "danger", dangerous: "danger", error: "danger", critical: "danger", crashed: "danger", failed: "danger", failure: "danger", down: "danger",
};
const statusClass = (value) => stateAliases[String(value || "").toLowerCase()] || "neutral";
const badge = (status, label) => `<span class="badge ${statusClass(status)}"><span class="dot"></span>${esc(label)}</span>`;
const healthStatus = (value) => statusClass(value);
const percentState = (value) => !Number.isFinite(Number(value)) ? "unhealthy" : Number(value) >= 92 ? "danger" : Number(value) >= 80 ? "unhealthy" : "healthy";
const palette = ["#efca47", "#e9e9e9", "#b0b0b0", "#d4af2a"];
const diagnostics = new Map();
let historyPayload = null;
let selectedHours = 24;
let driveQuery = "";
let driveLimit = 100;
// Fallback for the header summary: whatever index.html ships statically. The live
// inference sample overwrites #strata-summary only while it is fresh, and this
// snapshot restores the static text when inference goes unavailable again.
const strataSummaryFallback = $("strata-summary")?.textContent.trim() || "";
// Engine ids are lowercase slugs; keep the label humans already read in the static text.
const MODEL_DISPLAY = {"qwen3.8-flash-next-iq3_s": "Qwen3.8-Flash-Next IQ3_S"};

const stateLabel = (state) => ({healthy: "Healthy", unhealthy: "Unhealthy", disabled: "Disabled", danger: "Dangerous / crashed", neutral: "Unknown"}[statusClass(state)]);
const asArray = (value) => Array.isArray(value) ? value.filter((item) => item !== null && item !== undefined && String(item).trim()) : value ? [value] : [];

function diagnosticAttributes(key, record) {
  diagnostics.set(key, {
    title: record.title || "Health item",
    status: statusClass(record.status),
    label: record.label || stateLabel(record.status),
    summary: record.summary || "No additional summary was supplied by the health collector.",
    evidence: asArray(record.evidence),
    logs: asArray(record.logs),
    actions: asArray(record.actions),
    source: record.source || "Live dashboard data",
    updatedAt: record.updated_at || record.updatedAt || "",
  });
  return `role="button" tabindex="0" data-diagnostic-id="${esc(key)}" aria-label="Open health details for ${esc(record.title)}"`;
}

function itemDiagnostic(item, fallback = {}) {
  const supplied = item?.diagnostic || {};
  return {
    title: fallback.title || item?.name,
    status: item?.status || fallback.status,
    label: item?.status_label || fallback.label,
    summary: supplied.summary || fallback.summary || item?.detail || item?.note,
    evidence: supplied.evidence || fallback.evidence,
    logs: supplied.logs || fallback.logs,
    actions: supplied.actions || fallback.actions,
    source: supplied.source || fallback.source,
    updated_at: supplied.checked_at || fallback.updated_at,
  };
}

function renderList(target, values, emptyText = "No evidence was reported.") {
  target.innerHTML = values.length ? values.map((value) => `<li>${esc(value)}</li>`).join("") : `<li>${esc(emptyText)}</li>`;
}

function openDiagnostic(key) {
  const record = diagnostics.get(key);
  if (!record) return;
  $("health-detail-title").textContent = record.title;
  $("health-detail-status").innerHTML = badge(record.status, record.label);
  $("health-detail-summary").textContent = record.summary;
  renderList($("health-detail-evidence"), record.evidence);
  const logSection = $("health-log-section");
  logSection.hidden = !record.logs.length;
  $("health-detail-log").textContent = record.logs.join("\n");
  renderList($("health-detail-actions"), record.actions, record.status === "healthy" ? "No action required; continue monitoring." : "Review the evidence and escalate if the state persists.");
  $("health-detail-source").textContent = [record.source, record.updatedAt ? `Checked ${record.updatedAt}` : null].filter(Boolean).join(" · ");
  const dialog = $("health-detail");
  if (!dialog.open) dialog.showModal();
}

function humanBytes(value) {
  let size = Number(value || 0);
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
  return `${size >= 10 || index < 2 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}

function renderDriveInventory(data) {
  const body = $("drive-inventory");
  if (!body) return;
  const inventory = data || {};
  const rows = Array.isArray(inventory.folders) ? inventory.folders : [];
  const state = inventory.refresh_state || "unavailable";
  const stateClassName = state === "complete" || state === "cached" ? (inventory.error_count ? "unhealthy" : "healthy") : "unhealthy";
  $("drive-scan-status").className = `badge ${stateClassName}`;
  $("drive-scan-status").textContent = state === "complete" ? "Complete scan" : state === "cached" ? "Cached metadata" : state === "deferred" ? "Scan deferred" : state === "partial" ? "Partial scan" : state === "scanning" ? "Scan in progress" : "Unavailable";
  const generated = inventory.generated_at ? new Date(inventory.generated_at).toLocaleString() : "—";
  const freshness = inventory.stale ? " · last complete data may be stale" : "";
  $("drive-inventory-note").textContent = `${inventory.refresh_note || "No inventory status available."} Updated: ${generated}${freshness} Contents are not read.`;
  const search = $("drive-search");
  if (search && search.value !== driveQuery) search.value = driveQuery;
  const filtered = rows.filter((row) => !driveQuery || String(row.path || "").toLocaleLowerCase().includes(driveQuery.toLocaleLowerCase()));
  const visible = filtered.slice(0, driveLimit);
  $("drive-count").textContent = inventory.folder_count == null ? `${filtered.length} folders listed · total pending scan` : `${inventory.folder_count} folders · ${inventory.file_count ?? "—"} files · showing ${visible.length} of ${filtered.length}`;
  body.innerHTML = visible.length ? visible.map((row) => `<tr><td class="drive-path" style="padding-left:${Math.min(5, Number(row.depth || 0)) * 12 + 10}px">${esc(row.path)}</td><td>${row.direct_files == null ? "—" : esc(row.direct_files)}</td><td>${row.subfolders == null ? "—" : esc(row.subfolders)}</td><td class="drive-file">${esc(row.latest_file_path || "—")}</td><td>${esc(row.latest_file_display || "—")}</td></tr>`).join("") : `<tr><td colspan="5">${state === "deferred" ? "Inventory scan will run when the backup volume is idle." : "No matching folders."}</td></tr>`;
  const more = $("drive-more");
  more.hidden = visible.length >= filtered.length;
  more.textContent = `Show ${Math.min(100, filtered.length - visible.length)} more folders`;
}

function render(data) {
  if ($("nas")) {
    const nas = data.nas || {};
    const stale = !data.generated_at || Date.now() - Date.parse(data.generated_at) > 10 * 60 * 1000;
    const state = stale ? "unhealthy" : nas.status || "unhealthy";
    const volume = nas.volume || {};
    const accountSummary = (account) => {
      if (!account || account.enabled === null) return "Unavailable";
      const used = account.used_bytes == null ? "usage unavailable" : `${humanBytes(account.used_bytes)} used`;
      const quota = account.quota_bytes == null ? "quota unavailable" : `of ${humanBytes(account.quota_bytes)}`;
      const percent = account.used_percent == null ? "" : ` (${account.used_percent}%)`;
      return `${account.status_label || "Unknown"} · ${used} ${quota}${percent}`;
    };
    const rows = [
      ["NAS data volume", `${volume.used || "—"} used of ${volume.total || "—"} (${volume.used_percent || "—"})`],
      ["NAS volume free", volume.free || "—"],
      ["Drive/backup quotas", nas.quota || "—"],
      ["Clara Drive account", accountSummary(nas.accounts?.["clara-drive"])],
      ["Clara Backup account", accountSummary(nas.accounts?.["clara-backup"])],
      ["Clara Backup transfer", `${nas.clara_backup?.status_label || "Unverified"} · ${nas.clara_backup?.detail || "No report yet"}`],
      ["Long Term Trash", nas.trash_bytes == null ? "Unavailable" : `${humanBytes(nas.trash_bytes)} · ${nas.trash_items} entries`],
      ["Deletion retention", `${nas.retention_days || 1000} days`],
      ["Next archive expiration", nas.next_expiry || "—"],
      ["Last consistent backup", nas.backup_latest || "Not yet verified"],
      ["Physical disk", "Shared with system and backups · SMART shown below"],
      ["Windows backup", `${nas.windows_backup?.status_label || "Awaiting setup"} · ${nas.windows_backup?.detail || "No report yet"}`],
    ];
    $("nas").innerHTML = `<article ${diagnosticAttributes("clara-nas", itemDiagnostic({...nas, status: state}, {title: "Clara NAS", updated_at: data.generated_at}))} class="card health-clickable">
      <div class="card-head"><h3>Nextcloud and storage protection</h3>${badge(state, stale ? "Stale readings" : nas.status_label || "Not yet available")}</div>
      <div class="rows">${rows.map(([label, value]) => `<div class="row"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join("")}</div>
    </article>`;
  }
  const overall = data.overall || {status: "neutral", label: "Unknown"};
  $("overall").className = `badge ${statusClass(overall.status)}`;
  $("overall").innerHTML = `<span class="dot"></span>${esc(overall.label)}`;
  $("updated").textContent = `Updated ${data.generated_at_display || "—"}`;
  $("uptime").textContent = data.system?.uptime || "—";
  $("load").textContent = data.system?.load || "—";
  $("memory").textContent = data.system?.memory || "—";
  $("containers").textContent = data.system?.containers || "—";

  $("filesystems").innerHTML = (data.filesystems || []).map((filesystem, index) => `
    <article ${diagnosticAttributes(`ubuntu-filesystem-${index}`, itemDiagnostic(filesystem, {
      title: filesystem.name,
      summary: `${filesystem.used_percent} used; ${filesystem.free} free.`,
      evidence: [`Mount ${filesystem.mount}`, `Filesystem ${filesystem.fstype}`, `${filesystem.used} used of ${filesystem.total}`],
      actions: filesystem.status === "healthy" ? [] : ["Free space or restore the mount, then wait for the five-minute status refresh.", "If usage is critical, inspect the largest directories before deleting anything."],
      source: "Ubuntu df/findmnt collector",
      updated_at: data.generated_at_display,
    }))} class="card health-clickable">
      <div class="card-head"><h3>${esc(filesystem.name)}</h3>${badge(filesystem.status, filesystem.status_label)}</div>
      <div class="bar" aria-label="${esc(filesystem.used_percent)} used"><span style="width:${Math.min(100, Number(filesystem.used_percent_value || 0))}%"></span></div>
      <div class="detail">${esc(filesystem.used)} used of <strong>${esc(filesystem.total)}</strong> · ${esc(filesystem.free)} free</div>
      <div class="rows"><div class="row"><span>Mount</span><strong>${esc(filesystem.mount)}</strong></div><div class="row"><span>Filesystem</span><strong>${esc(filesystem.fstype)}</strong></div></div>
    </article>`).join("");

  $("disks").innerHTML = (data.disks || []).map((disk, index) => `
    <article ${diagnosticAttributes(`ubuntu-disk-${index}`, itemDiagnostic(disk, {
      title: disk.name,
      summary: disk.note,
      evidence: (disk.details || []).map((row) => `${row.label}: ${row.value}`),
      actions: statusClass(disk.status) === "healthy" ? ["No action required; keep scheduled SMART checks running."] : ["Do not write to a disk that reports failed SMART or uncorrectable sectors.", "Check cabling/mount state and run a long SMART self-test during a maintenance window."],
      source: "smartctl and Linux block-device state",
      updated_at: data.generated_at_display,
    }))} class="card health-clickable">
      <div class="card-head"><h3>${esc(disk.name)}</h3>${badge(disk.status, disk.status_label)}</div>
      <p class="detail">${esc(disk.model)} · ${esc(disk.connection)}</p>
      <div class="rows">${(disk.details || []).map((row) => `<div class="row"><span>${esc(row.label)}</span><strong>${esc(row.value)}</strong></div>`).join("")}</div>
      ${disk.note ? `<p class="detail">${esc(disk.note)}</p>` : ""}
    </article>`).join("");

  renderDriveInventory(data.drive_inventory);

  $("backups").innerHTML = (data.backups || []).map((job, index) => `
    <article ${diagnosticAttributes(`ubuntu-backup-${index}`, itemDiagnostic(job, {
      title: job.name,
      summary: `${job.detail}. Latest evidence: ${job.latest}.`,
      evidence: [`Schedule: ${job.schedule}`, `Newest artifact/log: ${job.latest}`],
      actions: statusClass(job.status) === "healthy" ? ["No action required; verify a restore periodically."] : statusClass(job.status) === "disabled" ? ["This backup is manual/on-demand. Run it when a new recovery point is required."] : ["Open the newest backup log and fix the first reported error.", "Run the job manually, verify checksums, and confirm the next dashboard refresh turns green."],
      source: "Ubuntu /storage backup artifact timestamps",
      updated_at: data.generated_at_display,
    }))} class="backup-item health-clickable">
      <div class="backup-copy"><strong>${esc(job.name)}</strong><span>${esc(job.detail)} · ${esc(job.schedule)}</span></div>
      <div class="backup-side">${badge(job.status, job.status_label)}<time>${esc(job.latest_label || "Latest")}: ${esc(job.latest)}</time>${job.name === "Google Drive" ? `<small class="backup-clean">${job.last_clean_sync ? `Last clean sync: ${esc(job.last_clean_sync)} · ${esc(job.last_clean_sync_age)} ago` : "No clean completed sync confirmed"}</small>` : ""}</div>
    </article>`).join("");

  $("services").innerHTML = (data.services || []).map((service, index) => `
    <article ${diagnosticAttributes(`ubuntu-service-${index}`, itemDiagnostic(service, {
      title: service.name,
      summary: service.detail,
      evidence: [service.detail, `Reported state: ${service.status_label}`],
      actions: statusClass(service.status) === "healthy" ? ["No action required."] : ["Review the state dump below, correct the failing dependency, then re-run the health check.", "If the service crashed repeatedly, inspect its journal before restarting it."],
      source: "Ubuntu service/container checks",
      updated_at: data.generated_at_display,
    }))} class="service-item health-clickable"><div><strong>${esc(service.name)}</strong><span>${esc(service.detail)}</span></div>${badge(service.status, service.status_label)}</article>`).join("");
}

function modelVram(model) {
  if (!model || typeof model !== "object") return 0;
  return Number(model.size_vram || model.size_vram_bytes || model.vram_bytes || 0);
}

function modelName(model) {
  if (typeof model === "string") return model;
  return model?.name || model?.model || model?.details?.family || "Unnamed model";
}

function renderHermes(data) {
  const overall = healthStatus(data.overall_status);
  $("hermes-overall").className = `badge ${overall}`;
  $("hermes-overall").innerHTML = `<span class="dot"></span>${esc(data.overall_status || "Unknown")}`;
  const generated = data.generated_at ? new Date(data.generated_at).toLocaleString() : "—";
  $("hermes-updated").textContent = `${data.host || "Hermes"} · ${generated}`;

  const system = data.system || {};
  const disks = system.disks || {};
  const cDisk = disks.C || {};
  const dDisk = disks.D || {};
  const cards = [
    {label: "CPU", value: `${system.cpu_percent ?? "—"}%`, status: percentState(system.cpu_percent), evidence: [`Current utilization: ${system.cpu_percent ?? "—"}%`], action: "Identify the highest-CPU process if sustained above 80%."},
    {label: "Memory", value: `${system.memory?.used_percent ?? "—"}%`, status: percentState(system.memory?.used_percent), evidence: [`Used: ${system.memory?.used_percent ?? "—"}%`, `Available: ${humanBytes(system.memory?.available_bytes)}`], action: "Check process RSS and WSL commit before restarting services."},
    {label: "Page file", value: `${system.page_file?.used_percent ?? "—"}%`, status: percentState(system.page_file?.used_percent), evidence: [`Used: ${system.page_file?.used_percent ?? "—"}%`, `Free: ${humanBytes(system.page_file?.free_bytes)}`], action: "Inspect commit usage and memory spill; do not disable the page file."},
    {label: "C: capacity health", value: `${cDisk.used_percent ?? "—"}%`, detail: `${humanBytes(cDisk.free_bytes)} free`, status: percentState(cDisk.used_percent)},
    {label: "D: capacity health", value: `${dDisk.used_percent ?? "—"}%`, detail: `${humanBytes(dDisk.free_bytes)} free`, status: percentState(dDisk.used_percent)},
    {label: "Hermes database", value: humanBytes(data.storage?.hermes_state_db_bytes), status: "healthy", evidence: [`Database size: ${humanBytes(data.storage?.hermes_state_db_bytes)}`], action: "If growth is unexpected, inspect retention and archived sessions before removing data."},
  ];
  $("hermes-metrics").innerHTML = cards.map((card, index) => `<article ${diagnosticAttributes(`hermes-metric-${index}`, {
    title: card.label, status: card.status, label: stateLabel(card.status), summary: `${card.label} is ${stateLabel(card.status).toLowerCase()}.`, evidence: card.evidence || [card.value, card.detail], actions: statusClass(card.status) === "healthy" ? ["No action required; watch the historical trend."] : [card.action || "Reduce usage and inspect the largest consumer."], source: "Hermes WSL2 health collector", updated_at: generated,
  })} class="metric health-clickable"><span>${esc(card.label)}</span><strong>${esc(card.value)}</strong>${card.detail ? `<span>${esc(card.detail)}</span>` : ""}${badge(card.status, stateLabel(card.status))}</article>`).join("");

  const inference = data.inference || {};
  const inferenceProcesses = Array.isArray(inference.processes) ? inference.processes : [];
  $("gpu-model-count").textContent = String(inference.loaded_model_count ?? inferenceProcesses.length ?? 0);
  $("gpu-models").innerHTML = inferenceProcesses.length ? inferenceProcesses.map((process) => `
    <div class="gpu-model"><strong>${esc(process.model || "Strata model")}</strong><span>${esc(inference.backend || "Strata")} · PID ${esc(process.pid)}${process.effective_context_size ? ` · context ${esc(process.effective_context_size)} active` : process.context_size ? ` · context ${esc(process.context_size)} requested` : ""}${process.context_size && process.effective_context_size && String(process.context_size) !== String(process.effective_context_size) ? ` (${esc(process.context_size)} requested)` : ""}${process.cache_type_k || process.cache_type_v ? ` · KV K:${esc(process.cache_type_k || "—")} V:${esc(process.cache_type_v || "—")}` : ""}${process.draft_cache_type_k || process.draft_cache_type_v ? ` · DFlash KV K:${esc(process.draft_cache_type_k || "—")} V:${esc(process.draft_cache_type_v || "—")}` : ""}${process.tensor_split ? ` · GPUs ${esc(process.tensor_split)}` : ""}${process.flash_attention ? ` · flash attention ${esc(process.flash_attention)}` : ""}${process.vision_encoder ? ` · vision ${esc(process.vision_encoder)}` : ""}</span></div>`).join("") : '<span class="hint">Strata server not detected.</span>';
  const alerts = Array.isArray(data.alerts) ? data.alerts : [];
  $("hermes-alerts").textContent = alerts.length ? `${alerts.length} alert${alerts.length === 1 ? "" : "s"}: ${alerts.join(" · ")}` : "No health API alerts";
  const services = Object.entries(data.services || {}).map(([key, service]) => {
    const heartbeat = service.heartbeat;
    const process = heartbeat?.process;
    const detail = [
      `HTTP ${service.http_status ?? "—"}`,
      `${service.latency_ms ?? "—"} ms`,
      heartbeat ? `heartbeat ${heartbeat.age_seconds ?? "—"}s` : null,
      process ? `PID ${process.pid ?? "—"}` : null,
      process ? `${humanBytes(process.memory_rss_bytes)} RSS` : null,
    ].filter(Boolean);
    const actions = key === "webui" ? ["Reload clara.local:8787 and retry the session switch.", "If a cross-origin warning returns, check the dedicated WebUI origin check below and Nginx forwarded Host/Origin headers."] : key.includes("line") ? ["Confirm the LINE listener heartbeat and webhook response, then inspect the last gateway error.", "Keep group replies blocked while the gateway is unhealthy."] : ["Inspect the error and heartbeat evidence, then restart only this service if the failure persists."];
    return {name: key.replaceAll("_", " "), status: healthStatus(service.status), label: service.status || "unknown", detail, diagnostic: {summary: service.error || `${key.replaceAll("_", " ")} returned HTTP ${service.http_status ?? "—"}.`, evidence: [...detail, service.url ? `Probe: ${service.url}` : null].filter(Boolean), logs: service.error ? [service.error] : [], actions, source: "Hermes /v1/health service probe", checked_at: generated}};
  });
  const tunnel = data.reverse_tunnel || {};
  services.push({name: "reverse tunnel", status: healthStatus(tunnel.status), label: tunnel.status || "unknown", detail: [`PID ${tunnel.pid ?? "—"}`, `server ${tunnel.server ?? "—"}`], diagnostic: {summary: "Carries the Windows Hermes health feed to the Ubuntu dashboard over loopback.", evidence: [`PID ${tunnel.pid ?? "—"}`, `Server ${tunnel.server ?? "—"}`, `Remote ${tunnel.remote_url ?? "—"}`], actions: ["If down, verify the WSL2 health service first, then restart the reverse-tunnel unit."], source: "Hermes reverse tunnel state", checked_at: generated}});
  for (const [key, watchdog] of Object.entries(data.watchdogs || {})) {
    const states = Object.values(watchdog.state || {});
    const failures = states.reduce((total, state) => total + Number(state.consecutiveFailures || 0), 0);
    const restarts = states.reduce((total, state) => total + Number(state.restartCount || 0), 0);
    const directState = watchdog.status ? healthStatus(watchdog.status) : failures ? "unhealthy" : "healthy";
    services.push({name: `${key.replaceAll("_", " ")} watchdog`, status: directState, label: watchdog.status || (failures ? `${failures} failures` : "healthy"), detail: [`${states.length || 1} monitored`, `${restarts} restarts`], diagnostic: {summary: watchdog.reason || `Watchdog reports ${failures} consecutive failures and ${restarts} restarts.`, evidence: [...Object.entries(watchdog).filter(([name]) => name !== "state").map(([name, value]) => `${name}: ${typeof value === "object" ? JSON.stringify(value) : value}`), ...Object.entries(watchdog.state || {}).map(([name, value]) => `${name}: ${JSON.stringify(value)}`)], actions: directState === "disabled" ? ["This legacy watchdog is intentionally retired after the WSL2 migration."] : failures ? ["Inspect the monitored unit journal before clearing failure counters.", "Confirm the service remains healthy after one watchdog interval."] : ["No action required."], source: "Hermes watchdog state", checked_at: generated}});
  }
  $("hermes-services").innerHTML = services.map((service, index) => `
    <article ${diagnosticAttributes(`hermes-service-${index}`, itemDiagnostic(service, {title: service.name, evidence: service.detail, source: "Hermes health API", updated_at: generated}))} class="service-item health-clickable"><div><strong>${esc(service.name)}</strong><div class="service-detail">${service.detail.map((item) => `<span>${esc(item)}</span>`).join("")}</div></div>${badge(service.status, service.label)}</article>`).join("");

  const cron = data.cron || {};
  const cronSummary = cron.summary || {};
  $("cron-summary").textContent = `${cronSummary.healthy ?? 0} healthy · ${cronSummary.failing ?? 0} failing · ${cronSummary.enabled ?? 0} enabled`;
  const scheduler = cron.scheduler || {};
  const cronRows = [{
    name: "Hermes cron scheduler",
    status: healthStatus(scheduler.status),
    label: scheduler.status || "unknown",
    detail: [`heartbeat ${scheduler.age_seconds ?? "—"}s ago`, `maximum ${scheduler.max_age_seconds ?? "—"}s`],
  }];
  for (const job of (Array.isArray(cron.key_jobs) ? cron.key_jobs : [])) {
    const failed = ["error", "failed", "failure"].includes(String(job.last_status || "").toLowerCase());
    cronRows.push({
      name: job.name || job.id || "cron job",
      status: job.state === "disabled" || job.enabled === false ? "disabled" : failed ? "danger" : job.last_status === "pending" ? "unhealthy" : "healthy",
      label: job.last_status || "pending",
      detail: [job.categories?.join(" / "), job.schedule, job.last_run_at ? `last ${new Date(job.last_run_at).toLocaleString()}` : "not run yet", job.next_run_at ? `next ${new Date(job.next_run_at).toLocaleString()}` : null, job.last_error || null].filter(Boolean),
    });
  }
  for (const [key, heartbeat] of Object.entries(data.audit || {})) {
    cronRows.push({
      name: key.replaceAll("_", " "),
      status: healthStatus(heartbeat.status),
      label: heartbeat.status || "unknown",
      detail: [heartbeat.reason || null, `heartbeat ${heartbeat.age_seconds ?? "—"}s ago`, `maximum ${heartbeat.max_age_seconds ?? "—"}s`].filter(Boolean),
    });
  }
  $("cron-jobs").innerHTML = cronRows.map((item, index) => `
    <article ${diagnosticAttributes(`hermes-cron-${index}`, {
      title: item.name, status: item.status, label: item.label, summary: item.detail.find((detail) => String(detail).toLowerCase().includes("error")) || `${item.name} is ${item.label}.`, evidence: item.detail, logs: item.detail.filter((detail) => String(detail).toLowerCase().includes("error")), actions: statusClass(item.status) === "healthy" ? ["No action required."] : statusClass(item.status) === "disabled" ? ["This job is intentionally disabled; enable it only if its function is still required."] : ["Inspect the last error, correct the dependency, and run the job once manually.", "Verify the next scheduled run records a healthy heartbeat."], source: "Hermes cron/audit health", updated_at: generated,
    })} class="service-item health-clickable"><div><strong>${esc(item.name)}</strong><div class="service-detail">${item.detail.map((detail) => `<span>${esc(detail)}</span>`).join("")}</div></div>${badge(item.status, item.label)}</article>`).join("");

  renderUsageAttribution(data);
}

function humanTokens(n) {
  if (n === null || n === undefined) return "—";
  const v = Number(n);
  if (!Number.isFinite(v)) return "—";
  if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e4 ? 0 : 1) + "k";
  return String(Math.round(v));
}

function legend(target, series) {
  $(target).innerHTML = series.map((item, index) => `<span class="legend-item"><span class="legend-line" style="--legend-color:${palette[index % palette.length]}"></span>${esc(item.label)}</span>`).join("");
}

function drawChart(canvasId, points, series, options = {}) {
  const canvas = $(canvasId);
  const context = canvas.getContext("2d");
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(300, canvas.clientWidth);
  const height = Math.max(180, canvas.clientHeight);
  canvas.width = Math.floor(width * ratio);
  canvas.height = Math.floor(height * ratio);
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);

  const plot = {left: 48, right: width - 14, top: 16, bottom: height - 30};
  context.font = '11px "IBM Plex Sans Thai"';
  context.lineWidth = 1;
  const sampleValue = (value) => value == null ? NaN : Number(value);
  const values = points.flatMap((point) => series.map((item) => sampleValue(point[item.key])).filter(Number.isFinite));
  const maximum = options.maximum || Math.max(options.minimumMaximum || 1, ...values, 1);

  for (let step = 0; step <= 4; step += 1) {
    const y = plot.top + (plot.bottom - plot.top) * step / 4;
    context.strokeStyle = "rgba(112,112,112,.34)";
    context.beginPath();
    context.moveTo(plot.left, y);
    context.lineTo(plot.right, y);
    context.stroke();
    context.fillStyle = "#b0b0b0";
    const value = maximum * (1 - step / 4);
    context.fillText(options.formatValue ? options.formatValue(value) : `${Math.round(value)}%`, 4, y + 4);
  }

  if (!points.length) {
    context.fillStyle = "#b0b0b0";
    context.fillText("No historical samples yet", plot.left + 10, (plot.top + plot.bottom) / 2);
    return;
  }
  const start = Number(points[0].ts);
  const end = Number(points[points.length - 1].ts);
  const span = Math.max(1, end - start);
  const xFor = (timestamp) => plot.left + (Number(timestamp) - start) / span * (plot.right - plot.left);
  const yFor = (value) => plot.bottom - Number(value) / maximum * (plot.bottom - plot.top);

  if (options.bar) {
    // kanban t_0c4cd846: bar mode — one bar group per point, series side by side.
    // A sub-pixel value still gets a visible minimum-height bar so 0.1 tok/s is never
    // invisible; hours without a value draw nothing at all (a gap, never a zero).
    const group = (plot.right - plot.left) / points.length;
    const inner = Math.max(4, group - Math.min(12, group * 0.25));
    const barWidth = Math.max(2, inner / series.length);
    points.forEach((point, pointIndex) => {
      const groupLeft = plot.left + pointIndex * group + (group - inner) / 2;
      series.forEach((item, seriesIndex) => {
        const value = sampleValue(point[item.key]);
        if (!Number.isFinite(value)) return;
        const barHeight = Math.max(2, Math.min(1, value / maximum) * (plot.bottom - plot.top));
        context.fillStyle = palette[seriesIndex % palette.length];
        context.fillRect(groupLeft + seriesIndex * barWidth, plot.bottom - barHeight,
          Math.max(2, barWidth - (series.length > 1 ? 2 : 0)), barHeight);
      });
      if (point.label && points.length <= 24) {
        context.fillStyle = "#b0b0b0";
        const labelWidth = context.measureText(point.label).width;
        context.fillText(point.label, groupLeft + (barWidth * series.length) / 2 - labelWidth / 2, height - 8);
      }
    });
    return;
  }

  series.forEach((item, index) => {
    context.strokeStyle = palette[index % palette.length];
    context.fillStyle = palette[index % palette.length];
    context.lineWidth = index === 0 ? 2 : 1.5;
    context.setLineDash(index > 1 ? [5, 4] : []);
    context.beginPath();
    let started = false;
    points.forEach((point) => {
      const value = sampleValue(point[item.key]);
      if (!Number.isFinite(value)) { started = false; return; }
      const x = xFor(point.ts);
      const y = yFor(value);
      if (!started) { context.moveTo(x, y); started = true; } else { context.lineTo(x, y); }
    });
    if (started) context.stroke();
    if (points.length === 1 && Number.isFinite(sampleValue(points[0][item.key]))) context.fillRect(xFor(points[0].ts) - 2, yFor(points[0][item.key]) - 2, 4, 4);
  });
  context.setLineDash([]);
  context.fillStyle = "#b0b0b0";
  context.fillText(new Date(start * 1000).toLocaleString([], {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"}), plot.left, height - 8);
  const endLabel = new Date(end * 1000).toLocaleString([], {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"});
  const endWidth = context.measureText(endLabel).width;
  context.fillText(endLabel, plot.right - endWidth, height - 8);
}

function renderHistory() {
  if (!historyPayload) return;
  const source = selectedHours === 168 ? historyPayload.ranges?.["7d"] || [] : historyPayload.ranges?.["24h"] || [];
  const cutoff = Math.floor(Date.now() / 1000) - selectedHours * 3600;
  const points = source.filter((point) => Number(point.ts) >= cutoff);
  const started = historyPayload.collection_started_at ? new Date(historyPayload.collection_started_at).toLocaleString() : "now";
  $("history-note").textContent = `${historyPayload.total_samples || 0} real sample${historyPayload.total_samples === 1 ? "" : "s"} · collecting every minute since ${started} · 90-day retention`;

  const diskSeries = [
    {key: "hermes_c", label: "Windows C:"},
    {key: "hermes_d", label: "Windows D:"},
    {key: "ubuntu_root", label: "Ubuntu /"},
    {key: "ubuntu_storage", label: "Ubuntu /storage"},
    {key: "nas_data", label: "NAS data volume"},
  ];
  const systemSeries = [
    {key: "hermes_cpu", label: "Hermes CPU"},
    {key: "hermes_memory", label: "Hermes RAM"},
    {key: "ubuntu_cpu", label: "Ubuntu CPU"},
    {key: "ubuntu_memory", label: "Ubuntu RAM"},
  ];
  const historicalGpuIds = Array.from(new Set(points.flatMap((point) => Object.keys(point))
    .map((key) => key.match(/^gpu(\d+)_vram_bytes$/)?.[1])
    .filter((index) => index != null)))
    .sort((left, right) => Number(left) - Number(right));
  const vramSeries = [
    {key: "gpu_vram_bytes", label: "Total VRAM"},
    ...historicalGpuIds.map((index) => ({key: `gpu${index}_vram_bytes`, label: `GPU ${index} VRAM`})),
  ];
  const gpuActivitySeries = historicalGpuIds.map((index) => ({
    key: `gpu${index}_utilization_percent`, label: `GPU ${index} activity`,
  }));
  drawChart("disk-chart", points, diskSeries, {maximum: 100});
  drawChart("system-chart", points, systemSeries, {maximum: 100});
  drawChart("vram-chart", points, vramSeries, {minimumMaximum: 1024 ** 3, formatValue: humanBytes});
  drawChart("gpu-activity-chart", points, gpuActivitySeries, {maximum: 100});
  legend("disk-legend", diskSeries);
  legend("system-legend", systemSeries);
  legend("vram-legend", vramSeries);
  legend("gpu-activity-legend", gpuActivitySeries);
}

async function refresh() {
  try {
    const response = await fetch(`status.json?t=${Date.now()}`, {cache: "no-store"});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    render(await response.json());
  } catch (error) {
    $("overall").className = "badge danger";
    $("overall").innerHTML = '<span class="dot"></span>Status unavailable';
    $("updated").textContent = error.message;
  }
}

async function refreshHermes() {
  try {
    const response = await fetch(`api/hermes-health?t=${Date.now()}`, {cache: "no-store"});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    renderHermes(await response.json());
  } catch (error) {
    $("hermes-overall").className = "badge danger";
    $("hermes-overall").innerHTML = '<span class="dot"></span>Unavailable';
    $("hermes-updated").textContent = error.message;
    $("hermes-alerts").textContent = "Ubuntu could not reach the Hermes health tunnel";
    usageUnavailable(error.message);
  }
}

// GPU telemetry has its own cached two-second source; minute health data never overwrites it.
const GPU_REFRESH_MS = 1000;   // the health API now samples at 1 s (owner request 2026-11-01)
const gpuMetric = (value, suffix) => typeof value === "number" && Number.isFinite(value) ? `${value}${suffix}` : "—";
const gpuBytes = value => typeof value === "number" && Number.isFinite(value) ? humanBytes(value) : "—";

function renderGpuLive(sample) {
  // Inference activity travels in the same live sample but does not depend on the GPU
  // probe, so render it before the GPU availability branch can return early.
  renderInferenceActivity(sample);
  renderSlotHistory(sample.slot_history || []);
  // Hourly throughput buckets ride the same live sample (inference_activity.history.hourly).
  renderHourlyHistory(sample);
  // Usage history rides the same 5 s tick; it does not depend on the GPU probe.
  recordUsageTick(sample);
  const stale = sample.stale === true || !Number.isFinite(sample.age_seconds) || sample.age_seconds > 90;
  const available = sample.status === "healthy" && !stale && Array.isArray(sample.devices) && sample.devices.length > 0;
  const status = available ? "healthy" : "unhealthy";
  $("gpu-live-status").className = `badge ${status}`;
  $("gpu-live-status").textContent = available ? "Live · 5 s" : stale && sample.status === "healthy" ? "Stale" : "Unavailable";
  const generated = sample.generated_at ? new Date(sample.generated_at).toLocaleTimeString() : "—";
  $("gpu-live-updated").textContent = available ? `${generated} · sample age ${sample.age_seconds.toFixed(1)} s` : `${generated} · ${sample.error || "Fresh GPU sample unavailable"}`;
  $("gpu-vram").textContent = available && sample.memory_used_bytes != null && sample.memory_total_bytes != null ? `${humanBytes(sample.memory_used_bytes)} / ${humanBytes(sample.memory_total_bytes)}` : "Unavailable";
  if (!available) {
    $("gpu-devices").innerHTML = '<p class="hint">Live GPU readings are unavailable. Waiting for a fresh driver sample; old values are not shown as current.</p>';
    return;
  }
  // Preserve the focused card across refreshes so keyboard users can open its evidence.
  const focusedId = document.activeElement?.dataset?.diagnosticId;
  $("gpu-devices").innerHTML = sample.devices.map((device) => {
    const thermal = device.thermal_slowdown === true;
    const state = thermal || Number(device.temperature_c) >= 85 ? "danger" : Number(device.temperature_c) >= 80 ? "unhealthy" : typeof device.temperature_c !== "number" ? "neutral" : "healthy";
    const activity = typeof device.utilization_percent === "number" ? Math.max(0, Math.min(100, device.utilization_percent)) : null;
    const used = typeof device.memory_used_percent === "number" ? Math.max(0, Math.min(100, device.memory_used_percent)) : null;
    return `<article ${diagnosticAttributes(`hermes-gpu-${device.index}`, {
      title: `GPU ${device.index} · ${device.name}`, status: state, label: thermal ? "Thermal slowdown" : stateLabel(state),
      summary: `${gpuMetric(device.utilization_percent, "%")} GPU kernel activity at ${gpuMetric(device.temperature_c, " °C")}.`,
      evidence: [sample.utilization_scope,
        `Memory-controller (bus) activity: ${gpuMetric(device.memory_utilization_percent, "%")}${typeof device.memory_utilization_percent === "number" ? ` (≈ ${Math.round(device.memory_utilization_percent / 100 * GPU_PEAK_BANDWIDTH_GBPS)} of ${GPU_PEAK_BANDWIDTH_GBPS} GB/s peak, estimated)` : ""} · SM ${gpuMetric(device.utilization_percent, "%")}`,
        `${gpuBytes(device.memory_free_bytes)} VRAM free of ${gpuBytes(device.memory_total_bytes)}`,
        `SM clock ${gpuMetric(device.sm_clock_mhz, " MHz")}${device.sm_clock_max_mhz ? ` of ${device.sm_clock_max_mhz} MHz max` : ""}`,
        `PCIe gen ${device.pcie_link_gen ?? "—"} × ${device.pcie_link_width ?? "—"} lanes`,
        `Power ${gpuMetric(device.power_w, " W")}${device.power_limit_w ? ` of ${device.power_limit_w} W limit` : ""}`,
        `Fan: ${gpuMetric(device.fan_percent, "%")}`,
        `Throttle reasons: ${(device.throttle_reasons || []).join(", ") || "none active"}`,
        `Thermal slowdown: ${device.thermal_slowdown == null ? "unavailable" : thermal ? "active" : "not active"}`,
        `Query: ${gpuMetric(sample.query_duration_ms, " ms")}`],
      actions: thermal ? ["Inspect cooling and the active workload before pausing or restarting anything."] : ["Observe activity during actual inference. NVIDIA device activity includes other GPU workloads; it is not a per-process CUDA percentage."],
      source: sample.source, updated_at: generated,
    })} class="gpu-device health-clickable">
      <div class="gpu-device-head"><strong>GPU ${esc(device.index)} · ${esc(device.name)}</strong>${badge(state, thermal ? "Thermal slowdown" : "Live")}</div>
      <div class="gpu-live-metrics"><div><span>CUDA / GPU activity</span><strong>${esc(gpuMetric(device.utilization_percent, "%"))}</strong></div><div><span>Temperature</span><strong>${esc(gpuMetric(device.temperature_c, " °C"))}</strong></div></div>
      <div class="bar gpu-activity-bar" aria-label="${activity == null ? "GPU activity unavailable" : `${activity} percent GPU activity`}"><span style="width:${activity ?? 0}%"></span></div>
      <div class="gpu-device-detail"><span>VRAM ${esc(gpuMetric(used, "%"))} used · tuning target ~95%</span><span>${gpuBytes(device.memory_free_bytes)} free</span><span>Fan ${esc(gpuMetric(device.fan_percent, "%"))}</span><span>${esc(gpuMetric(device.power_w, " W"))}${device.power_limit_w ? ` / ${esc(device.power_limit_w)} W` : ""}</span><span>Bus ${esc(gpuMetric(device.memory_utilization_percent, "%"))}</span><span>SM ${esc(gpuMetric(device.sm_clock_mhz, " MHz"))}</span><span>PCIe ${esc(device.pcie_link_gen ?? "—")}×${esc(device.pcie_link_width ?? "—")}</span>${(device.throttle_reasons || []).length ? `<span>Throttle: ${esc(device.throttle_reasons.join(", "))}</span>` : ""}</div>
    </article>`;
  }).join("");
  if (focusedId) {
    const target = Array.from($("gpu-devices").querySelectorAll("[data-diagnostic-id]")).find(item => item.dataset.diagnosticId === focusedId);
    target?.focus({preventScroll: true});
  }
}

// Every phase word the health API can put in `phase` (prefilling / generating / idle / mixed /
// unavailable) and every state word the engine puts in a slot (`idle`, `ready`, `reading`,
// `decoding`, `generation`, `writing`). An unmapped value is printed as the raw engine value
// prefixed `phase:` — the panel never says "Unknown" while the box is doing something.
const PHASE_LABELS = {
  generating: "Generating",
  generation: "Generating",
  answering: "Generating",
  decoding: "Generating",
  prefilling: "Prefilling",
  processing: "Processing",
  reading: "Reading prompt",
  writing: "Writing",
  admitting: "Admitting",
  queued: "Queued",
  waiting: "Waiting",
  ready: "Ready",
  idle: "Idle",
  mixed: "Mixed (read + decode)",
  unavailable: "engine down",
  restarting: "engine restarting",
  stale: "stale",
};

const inferencePhaseLabel = (phase) => {
  const raw = phase === null || phase === undefined ? "" : String(phase);
  const mapped = PHASE_LABELS[raw.toLowerCase()];
  if (mapped) return mapped;
  return raw ? `phase: ${raw}` : "no sample";
};

// The headline badge is one of three different facts, and they must read differently:
//   Generating / Prefilling / Idle   — a live phase, with how many slots are doing it
//   stale · 12.4s                    — the newest sample we hold is older than the refresh
//   engine down · <reason>           — the engine is not answering at all
// `age_seconds` is the health API's own freshness of the GPU block; `stale_after_seconds` is its
// ceiling. The page refreshes every second, so 6 s is the point where a sample stops being live.
const STALE_AFTER_SECONDS = 6;

function inferenceHeadline(sample) {
  const activity = sample.inference_activity;
  if (!activity) {
    return { text: `no sample · ${sample.error || "health API unreachable"}`, state: "unhealthy" };
  }
  if (activity.status === "unavailable") {
    const why = activity.error || activity.reason || activity.summary || "engine not answering";
    return { text: `engine down · ${why}`, state: "unhealthy" };
  }
  if (activity.engine_restarting === true) {
    // The engine is not answering because it is restarting (it crashed, or it is loading
    // its weights again).  This is a different fact from "the sample failed", and the
    // panel must say so: the age of the last good sample is the honest number.
    const since = Number(activity.last_seen_age_seconds);
    return {
      text: `engine restarting · ${Number.isFinite(since) ? `last seen ${since.toFixed(0)}s ago` : "no live sample"}`,
      state: "unhealthy",
    };
  }
  const age = Number(sample.age_seconds);
  const limit = Number(sample.stale_after_seconds) || STALE_AFTER_SECONDS;
  if (sample.stale === true || !Number.isFinite(age) || age > limit) {
    return { text: `stale · ${Number.isFinite(age) ? age.toFixed(1) : "?"}s`, state: "unhealthy" };
  }
  const phase = inferencePhaseLabel(activity.phase);
  if (activity.status === "busy") {
    // The engine's own slot count is its shape (the "Engine" row below shows it); what an
    // operator needs here is how many requests are in flight right now.
    const inflight = Number(activity.in_flight ?? (activity.queue || {}).processing);
    return { text: `${phase} · ${Number.isFinite(inflight) ? inflight : "?"} in flight`, state: "healthy" };
  }
  return { text: phase, state: "healthy" };
}

// RTX 3060 12 GB memory bandwidth, used only to turn the driver's memory-controller
// percentage into an "achieved vs peak" estimate. Labelled as an estimate wherever shown.
const GPU_PEAK_BANDWIDTH_GBPS = 360;

// Host RAM held by the prompt cache, from the engine's own "cache state" log line.
// Shared between the detail rows and the slot evidence; a fresh sample rewrites it.
let promptCacheEvidence = "Prompt cache (RAM): unknown";

// Header summary built from fields the health API already returns under
// inference_activity.server (engine_version, model, context_per_slot, batch_slots, kv).
// Missing fields are simply omitted; with nothing to report we keep the static text.
function buildStrataSummary(server) {
  const parts = [];
  if (server.engine_version) parts.push(`${String(server.backend || "Strata").charAt(0).toUpperCase()}${String(server.backend || "Strata").slice(1)} ${server.engine_version}`);
  if (server.quant || server.model) parts.push(String(server.quant || MODEL_DISPLAY[String(server.model)] || server.model));
  if (Number.isFinite(Number(server.context_per_slot))) parts.push(`${Number(server.context_per_slot).toLocaleString()} ctx`);
  const slots = server.batch_slots ?? null;
  if (slots != null) parts.push(`${slots} slot${slots === 1 ? "" : "s"}`);
  if (server.kv) parts.push(`${String(server.kv).toUpperCase()} KV`);
  return parts.length ? `${parts.join(" · ")} · 4× RTX 3060 · Hindsight local` : strataSummaryFallback;
}

// Cache bars. Every width is a share of one unit, and the unit is named on the bar, so a MiB
// share is never drawn as if it were a token share. Three domains, three units:
//   prompt tokens     — served from cache vs read again (engine reused_tokens / prompt_tokens)
//   parked cache RAM  — resident in host RAM vs the budget it was launched with (MiB)
//   expert arena      — primary tier, secondary tier, free (MiB of the pinned host arena)
// A counter the engine does not report renders as `unavailable`, never as a zero-width guess.
function segBar(el, segments, label) {
  if (!el) return;
  el.innerHTML = segments.map(([cls, share, title]) =>
    `<span class="seg ${cls}" style="width:${Math.max(0, Math.min(100, share)).toFixed(1)}%" title="${esc(title)}"></span>`).join("")
    + `<span class="seg-label">${esc(label)}</span>`;
}

function renderCacheBars(activity) {
  const pc = activity.prompt_cache || {};
  const ex = activity.expert_cache || {};
  const num = (v) => Number.isFinite(Number(v)) ? Number(v).toLocaleString() : "—";

  const tokensBar = $("inference-token-cache-bar");
  if (tokensBar) {
    const promptTokens = Number(pc.prompt_tokens), reused = Number(pc.reused_tokens);
    if (pc.status === "healthy" && Number.isFinite(promptTokens) && Number.isFinite(reused) && promptTokens > 0) {
      const fresh = Math.max(0, promptTokens - reused);
      const cachedPct = 100 * reused / promptTokens;
      segBar(tokensBar, [
        ["cached", cachedPct, `${num(reused)} prompt tokens served from the cache`],
        ["fresh", 100 - cachedPct, `${num(fresh)} prompt tokens read again`],
      ], `prompt tokens ${humanTokens(promptTokens)} · ${cachedPct.toFixed(1)}% cached (${humanTokens(reused)}) · ${(100 - cachedPct).toFixed(1)}% freshly read (${humanTokens(fresh)})`);
    } else {
      tokensBar.innerHTML = `<span class="seg-label">prompt tokens: unavailable from the engine</span>`;
    }
  }

  const ramBar = $("inference-cache-bar");
  if (ramBar) {
    const parked = Number(pc.parked_mib ?? pc.mib), limit = Number(pc.limit_mib);
    if (pc.status === "healthy" && Number.isFinite(parked) && Number.isFinite(limit) && limit > 0) {
      const free = Math.max(0, limit - parked);
      segBar(ramBar, [
        ["cached", 100 * parked / limit, `parked ${humanBytes(parked * 1024 * 1024)}`],
        ["free", 100 * free / limit, `free ${humanBytes(free * 1024 * 1024)}`],
      ], `parked conversation cache ${num(Math.round(parked))} MiB of ${num(Math.round(limit))} MiB (${(100 * parked / limit).toFixed(1)}%) · ${num(pc.parked_slots)}/${num(pc.slots)} slots parked · ${num(pc.requests_reused)}/${num(pc.requests)} requests reused · ${num(pc.parks)} parks, ${num(pc.restores)} restores, ${num(pc.evictions)} evictions`);
    } else {
      ramBar.innerHTML = `<span class="seg-label">parked cache budget: unavailable from the engine</span>`;
    }
  }

  const expertBar = $("inference-expert-cache-bar");
  if (expertBar) {
    const arena = Number(ex.arena_mib), resident = Number(ex.resident_mib), primary = Number(ex.primary_mib);
    if (ex.status === "healthy" && Number.isFinite(arena) && arena > 0) {
      const secondary = Number.isFinite(primary) ? Math.max(0, resident - primary) : 0;
      const free = Number.isFinite(Number(ex.free_mib)) ? Number(ex.free_mib) : Math.max(0, arena - resident);
      segBar(expertBar, [
        ["cached", 100 * (Number.isFinite(primary) ? primary : 0) / arena, `primary tier ${num(primary)} MiB`],
        ["fresh", 100 * secondary / arena, `secondary tier ${num(secondary)} MiB`],
        ["free", 100 * free / arena, `free ${num(Math.round(free))} MiB of ${num(Math.round(arena))} MiB arena`],
      ], `expert cache ${num(resident)} of ${num(Math.round(arena))} MiB (${(100 * resident / arena).toFixed(1)}%) · primary ${num(primary)} MiB · secondary ${num(secondary)} MiB · free ${num(Math.round(free))} MiB (${(100 * free / arena).toFixed(1)}%) · slots ${num(ex.slots_primary)}/${num(ex.slots_total)}`);
    } else {
      expertBar.innerHTML = `<span class="seg-label">expert cache: unavailable from the engine</span>`;
    }
  }
}

// Hindsight gets its own card because it is a different service from the inference engine: the
// embedded memory API on 127.0.0.1, bank `hermes`. The health API reads its operations queue even
// when Strata is down, so "engine down" and "Hindsight down" never collapse into one word.
function renderHindsightCard(sample) {
  const statusEl = $("hindsight-status");
  const updatedEl = $("hindsight-updated");
  const metricsEl = $("hindsight-metrics");
  const detailEl = $("hindsight-detail");
  if (!statusEl || !metricsEl) return;
  const activity = sample.inference_activity || null;
  const hindsight = (activity && activity.hindsight) || sample.hindsight || null;
  const metric = (label, value) => `<div class="metric"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`;
  const row = (label, value) => `<div class="row"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`;

  if (!hindsight || hindsight.status !== "healthy") {
    const why = hindsight ? (hindsight.error || hindsight.reason || "memory API not answering") : "no hindsight block in payload";
    statusEl.className = "badge unhealthy";
    statusEl.textContent = `Hindsight down · ${why}`;
    if (updatedEl) updatedEl.textContent = "no queue data";
    metricsEl.innerHTML = metric("Memory API", "down") + metric("Reason", why);
    if (detailEl) detailEl.innerHTML = "";
    return;
  }

  // The payload's keys are processing / pending / failed / completed / sampled (a count, not a
  // list). Reading `pending_operations` &co. silently produced zeros on a healthy queue, which is
  // how "missing Hindsight" looked like a working card. Keys now match what the API sends.
  const processing = Number(hindsight.processing || 0);
  const pending = Number(hindsight.pending || 0);
  const failed = Number(hindsight.failed || 0);
  const completed = Number(hindsight.completed || 0);
  const sampled = Number(hindsight.sampled || 0);
  statusEl.className = `badge ${failed > 0 ? "unhealthy" : "healthy"}`;
  statusEl.textContent = failed > 0
    ? `up · ${failed} operation${failed === 1 ? "" : "s"} failed`
    : processing > 0 ? `up · retaining ${processing}` : "up";
  // `checked_at_epoch` is the queue sample's own stamp; the card reports its age so an old
  // reading cannot be read as a live queue.
  const checkedEpoch = Number(hindsight.checked_at_epoch);
  const sampleAge = Number.isFinite(checkedEpoch) ? Math.max(0, Math.round((Date.now() / 1000) - checkedEpoch)) : null;
  if (updatedEl) updatedEl.textContent = hindsight.checked_at
    ? `${new Date(hindsight.checked_at).toLocaleTimeString()} · queue sample ${sampleAge ?? "?"} s ago`
    : "no queue sample";

  metricsEl.innerHTML = [
    metric("Processing", `${processing} operation${processing === 1 ? "" : "s"}`),
    metric("Pending", `${pending} waiting`),
    metric("Failed", failed ? `${failed} · ${hindsight.last_failed_error || "no error kept"}` : "0"),
    metric("Completed", completed.toLocaleString()),
    metric("Bank", hindsight.bank || "—"),
    metric("Queue window", sampled ? `last ${sampled} operations` : "—"),
  ].join("");

  const rows = [];
  // The API reports the live queue as `in_flight_by_type` ({"consolidation": 2}), not a list of
  // objects. A list-shaped payload is still accepted so the card does not have to be rewritten if
  // the API ever grows per-operation detail.
  const inFlight = hindsight.in_flight_by_type;
  if (inFlight && typeof inFlight === "object" && !Array.isArray(inFlight)) {
    Object.entries(inFlight).forEach(([type, count]) => {
      rows.push(row(`in flight · ${type}`, `${count} operation${Number(count) === 1 ? "" : "s"}`));
    });
  } else if (Array.isArray(hindsight.in_flight)) {
    hindsight.in_flight.forEach((item) => {
      const age = Number.isFinite(Number(item.age_seconds)) ? `${Number(item.age_seconds).toFixed(1)} s` : "—";
      rows.push(row(`in flight · ${item.operation || "operation"}`,
        `${item.state || "—"} · class ${item.class || "—"} · started ${age} ago`));
    });
  }
  if (hindsight.last_event_age_seconds !== null && hindsight.last_event_age_seconds !== undefined) {
    rows.push(row("queue · last event", `${Number(hindsight.last_event_age_seconds).toFixed(1)} s ago`));
  }
  if (hindsight.last_failed_age_seconds !== null && hindsight.last_failed_age_seconds !== undefined) {
    rows.push(row("queue · last failure", `${Number(hindsight.last_failed_age_seconds).toFixed(1)} s ago`));
  }
  if (hindsight.note) rows.push(row("queue note", hindsight.note));
  if (!rows.length) rows.push(row("queue", "empty · nothing retaining"));
  if (detailEl) detailEl.innerHTML = rows.join("");
}

function renderInferenceActivity(sample) {
  const activity = sample.inference_activity;
  // The API keeps serving a sample for 90 s, but the page refreshes every second: a sample older
  // than 6 s is not a live phase, and it has to say so with the age instead of a phase.
  const ageSeconds = Number(sample.age_seconds);
  const stale = sample.stale === true || !Number.isFinite(ageSeconds) || ageSeconds > STALE_AFTER_SECONDS;
  // The engine is restarting: the API returns the last known state, clearly flagged, plus
  // the parts that do not depend on the engine (the chats in flight, Hindsight).  The panel
  // renders those and says the engine is down, instead of going blank - an empty panel
  // cannot be told apart from "the sample failed".
  const restarting = Boolean(activity) && activity.engine_restarting === true;
  const available = Boolean(activity) && activity.status !== "unavailable" && !stale;
  const generated = sample.generated_at ? new Date(sample.generated_at).toLocaleTimeString() : "—";
  const headline = inferenceHeadline(sample);
  $("inference-status").className = `badge ${statusClass(headline.state)}`;
  $("inference-status").textContent = headline.text;
  $("inference-updated").textContent = `${generated} · sample age ${Number.isFinite(ageSeconds) ? ageSeconds.toFixed(1) : "—"} s`
    + ((available && !restarting) ? "" : ` · ${activity ? (activity.error || activity.summary || activity.status) : (sample.error || "no inference sample in payload")}`);
  // Hindsight is a separate service and gets rendered even when inference is unavailable.
  renderHindsightCard(sample);
  if (!available && !restarting) {
    // Never present a stale reading as current activity.
    promptCacheEvidence = "Prompt cache (RAM): unknown";
    const summaryEl = $("strata-summary");
    if (summaryEl) summaryEl.textContent = strataSummaryFallback;
    $("inference-metrics").innerHTML = "";
    $("inference-slots").innerHTML = '<span class="hint">Inference activity is unavailable. Old values are not shown as current.</span>';
    $("inference-chats").innerHTML = '<span class="hint">Chats in flight are unavailable.</span>';
    $("inference-request-history").innerHTML = '<p class="hint">Request input/output history is unavailable.</p>';
    $("inference-detail").innerHTML = "";
    // Controls stay visible even when inference is unavailable: Hindsight can be up (or being
    // paused) while the engine is down — exactly when these buttons are wanted.
    renderHindsightControls(sample.hindsight_control || {});
    return;
  }
  const phase = inferencePhaseLabel(activity.phase);
  // Fresh engine readback: rewrite the header summary from live fields.
  const summaryEl = $("strata-summary");
  if (summaryEl) summaryEl.textContent = buildStrataSummary(activity.server || {});
  const progress = activity.prompt_progress;
  const generation = activity.generation;
  const queue = activity.queue || {};
  // Requests the engine is holding back (live.queued + live.waiting). The pane used to hide this
  // and show only "busy / slots", which made an idle slot beside a queue look like a scheduler bug
  // (owner, 2026-11-11). With a free slot the requests wait on the single pipelined prompt reader
  // (STRATA_PIPED_CONCURRENT), not on capacity.
  const deferred = Number(queue.deferred);
  const deferredCount = Number.isFinite(deferred) ? deferred : 0;
  const serverCfg = activity.server || {};
  const hindsight = activity.hindsight || {};
  // Host RAM held by the prompt cache, from the engine's own "cache state" log line.
  // Computed BEFORE the slot cards render since their dialogs quote this line. The
  // cache runs with --cache-ram -1: a missing MiB limit means "no limit", and an
  // unreadable log line means "unknown" - never a guess.
  const promptCache = activity.prompt_cache || {};
  promptCacheEvidence = promptCache.status === "healthy"
    ? `Prompt cache (RAM): ${(promptCache.mib / 1024).toFixed(1)} GiB · ${promptCache.prompts ?? "unknown"} prompts`
      + (typeof promptCache.limit_mib === "number" ? ` of ${(promptCache.limit_mib / 1024).toFixed(0)} GiB` : " · no limit")
      + (promptCache.tokens_est ? `, ~${promptCache.tokens_est.toLocaleString()} tokens (${promptCache.tokens_limit ? promptCache.tokens_limit.toLocaleString() : "no limit"} limit)` : "")
    : "Prompt cache (RAM): unknown";
  const inFlight = Object.entries(hindsight.in_flight_by_type || {}).map(([type, count]) => `${type} ${count}`).join(" · ");
  // Accumulated throughput: the box's total right now, summed over every slot that is decoding.
  // `generation.decode_tokens_per_second` is the HEADLINE slot's rate, so quoting it as "the decode
  // rate" under-reports a six-slot engine by up to six times. Per-slot rates stay in the slot cards.
  // Owner, 2026-11-05: average per second, not the instantaneous sample. A full MTP verify window
  // landing inside one sample reads ~300 tok/s and 60 the next; the API now publishes a 5 s average
  // (tok_s_avg) which is summed here, with the raw peak kept beside it.
  const slotRates = (Array.isArray(activity.slots) ? activity.slots : [])
    .map(sl => Number(sl && (sl.tok_s_avg ?? sl.tok_s))).filter(v => Number.isFinite(v) && v > 0);
  const aggDecode = slotRates.length ? slotRates.reduce((a, b) => a + b, 0) : null;
  const slotPeaks = (Array.isArray(activity.slots) ? activity.slots : [])
    .map(sl => Number(sl && sl.tok_s)).filter(v => Number.isFinite(v) && v > 0);
  const peekDecode = slotPeaks.length ? Math.max(...slotPeaks) : null;
  const aggPrefill = Number(activity.prefill_tok_s_mean);
  const servedRate = (() => {
    const r = (activity.rates || {}).avg || {};
    return Number.isFinite(Number(r.served_tok_s)) ? Number(r.served_tok_s) : null;
  })();
  $("inference-metrics").innerHTML = [
    ["Requests in flight", `${activity.in_flight ?? (activity.queue || {}).processing ?? "—"}${deferredCount > 0 ? ` · ${deferredCount} waiting` : ""}`],
    ["Engine",
      [
        serverCfg.batch_slots != null ? `${serverCfg.batch_slots} batch slots (concurrent requests)` : null,
        serverCfg.batch_groups != null ? `${serverCfg.batch_groups} groups` : null,
        serverCfg.kv || null,
        serverCfg.context_per_slot ? `ctx ${Math.round(Number(serverCfg.context_per_slot) / 1024)}k` : null,
      ].filter(Boolean).join(" · ") || "—"],
    [phase === "Prefilling" ? "Prefill progress" : "Phase",
      phase === "Prefilling" && progress
        ? `${progress.percent}%${progress.rate_tokens_per_second ? ` · ${progress.rate_tokens_per_second} tok/s` : ""}${progress.eta_seconds != null ? ` · ETA ${Math.ceil(progress.eta_seconds)} s` : ""}`
        : phase],
    ["Throughput now · all slots",
      (aggDecode != null ? `decode ${aggDecode.toFixed(1)} tok/s avg` : "decode —")
      + (peekDecode != null ? ` · peak ${peekDecode.toFixed(0)}` : "")
      + (Number.isFinite(aggPrefill) && aggPrefill > 0 ? ` · prefill ${aggPrefill.toFixed(1)} tok/s` : "")
      + (slotRates.length ? ` · ${slotRates.length} decoding` : "")],
    ["Prefill rate", typeof activity.prefill_tok_s_mean === "number" ? `${activity.prefill_tok_s_mean.toFixed(1)} tok/s` : "—"],
    ["Hindsight ops", hindsight.status === "healthy" ? `${hindsight.processing} processing · ${hindsight.pending} pending` : "—"],
  ].map(([label, value]) => `<div class="metric"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join("");
  const clients = (activity.clients || []).map((client) => `${client.name || "unknown"} (pid ${client.pid})`).join(", ") || "No client connected";
  // The exact JSON the health API returned for this section, so a click can show the
  // raw text the panel's numbers were derived from (sanity check, not a summary).
  const rawPayload = JSON.stringify(activity, null, 2);
  // WHO is in flight, by chat title: the engine counts requests but cannot name its
  // callers, so the request path resolves each request back to the session that sent it.
    const chats = activity.chats || {};
    const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;");
    // Owner 2026-11-28 — four defects fixed here:
    //  1. a state string is never the row's identity (identity always non-empty, never a tag);
    //  2. non-chat internal calls collapse into ONE line (source named), no chat rows;
    //  3. worker sessions read as "profile · W-id worker", never as leaked prompt text;
    //  4. running/waiting/queued semantics kept, queue position added, clock source labelled.
    const wsId = (text) => {
      const m = String(text || "").match(/workstream\s*\((W\d+)/i);
      return m ? m[1] : null;
    };
    const chatIdentity = (item) => {
      const prof = item.profile ? String(item.profile) : null;
      const sid = item.session_id ? String(item.session_id).split("_").pop() : null;
      const wid = wsId(item.preview || "") || wsId(item.title || "");
      const title = String(item.title || "").trim();
      // first-message fallback: the stored "title" is just raw prompt text cut to 80 chars
      const fallback = !!title && title !== "(untitled)" && item.preview
        && title.length >= 75 && String(item.preview).startsWith(title.slice(0, 60));
      if (wid) return `${prof || "worker"} · ${wid} worker`;
      if (fallback) return `${prof || "session"} · worker session ${sid || ""}`.trim();
      if (title && title !== "(untitled)") return prof ? `${prof} · ${title}` : title;
      if (prof) return `${prof} · ${item.source || "session"} ${sid || ""}`.trim();
      return `unattributed request${sid ? " " + sid : ""}`;
    };
    // Internal calls: no joinable session AND a tiny prompt. Measured 2026-11-28: these are
    // agent.auxiliary_client approval-classifier polls (~500-620 tok, ~30 s cadence, no session).
    const isInternalCall = (item) => !item.session_id && Number(item.prompt_tokens) <= 2000;
    const internal = [];
    const visibleReading = [];
    const visibleGenerating = [];
    for (const item of (chats.reading || [])) {
      (isInternalCall(item) ? internal : visibleReading).push(item);
    }
    for (const item of (chats.generating || [])) {
      if (!isInternalCall(item)) visibleGenerating.push(item);
    }
    // The queue's own tag is the PHASE (the agent's: compressing context, running a tool, waiting
    // for the model).  The engine's WAIT/GEN only says whether the tokens are moving - the tag
    // says WHY the chat is waiting, which is the question the owner actually asks.
    const chatRows = (list, kind) => (list || []).map((item) => {
      const bits = chatIdentity(item);
      const waited = typeof item.for_s === "number" ? `${Math.round(item.for_s)}s` : "—";
      // The engine's own split for THIS request: how much of the prompt it reused from the
      // conversation cache and how much it had to read fresh (the proxy reads it out of the
      // engine's prompt-progress chunk).  The rough character estimate is only a fallback.
      const hasSplit = typeof item.prompt_total === "number" && item.prompt_total > 0;
      const tokens = hasSplit
        ? `${Number(item.new_tokens || 0).toLocaleString()} new · ${Number(item.reused_tokens || 0).toLocaleString()} cached`
        : (typeof item.prompt_tokens === "number" && item.prompt_tokens > 0
            ? `${item.prompt_tokens.toLocaleString()} tok` : "");
      // The queue's rows are oldest-first, so the position is how many requests are ahead of
      // that chat - the number the owner asks for when a chat is slow.
      const position = typeof item.position === "number" && item.position > 0 ? `#${item.position}` : "";
      const tag = String(item.tag || (kind === "generating" ? "generating" : "waiting for the model"));
      const phase = String(item.phase || "");
      const shown = [position, bits, tag, waited, tokens].filter(Boolean).join(" · ");
      const detail = phase && phase !== tag ? `<span class="chat-phase">${esc(phase)}</span>` : "";
      const cls = esc(tag.toLowerCase().replace(/[^a-z ]/g, "").trim().replace(/ /g, "-"));
      return `<div class="chat-row"><span class="chat-kind ${esc(kind)} ${cls}">${esc(tag)}</span>` +
             `<span class="chat-title">${esc(shown)}</span>${detail}</div>`;
    });
    const chatHtml = chatRows(visibleReading, "reading").concat(chatRows(visibleGenerating, "generating"));
    let internalHtml = "";
    if (internal.length) {
      const ages = internal.map(i => i.for_s).filter(v => typeof v === "number");
      const rng = ages.length ? `age ${Math.round(Math.min(...ages))}–${Math.round(Math.max(...ages))}s` : "age —";
      internalHtml = `<div class="chat-row chat-internal"><span class="chat-kind internal">internal</span>` +
        `<span class="chat-title">${esc(`small no-session calls (auxiliary approval classifier is the measured source) ${internal.length} in flight · ${rng} · not chats`)}</span></div>`;
    }
    const clockHtml = (chatHtml.length || internalHtml)
      ? `<div class="chat-row chat-clock"><span class="chat-title">${esc("clock: age counts from when the clamp proxy sent the request; #position is proxy-side arrival order")}</span></div>` : "";
    // The conversation cache: what it gave back, so a cold read is visible as such.
    const cache = (activity.engine && activity.engine.cache) || chats.cache || {};
    const cacheBits = [];
    if (cache.parked !== undefined && cache.parked !== null) {
      const gib = Number(cache.bytes || 0) / 1073741824;
      cacheBits.push(`${cache.parked} parked${gib > 0.05 ? ` · ${gib.toFixed(1)} GiB` : ""}`);
    }
    if (cache.requests) {
      const reused = Number(cache.requests_reused || 0);
      const req = Number(cache.requests || 0);
      const tok = Number(cache.prompt_tokens || 0);
      const rtok = Number(cache.reused_tokens || 0);
      cacheBits.push(`the reuse: ${reused}/${req} requests` +
                     (tok > 0 ? ` · ${(100 * rtok / tok).toFixed(0)}% of the prompt tokens` : ""));
    }
    if (cache.evictions) cacheBits.push(`${cache.evictions} evictions`);
    const cacheRow = cacheBits.length
      ? `<div class="chat-row chat-cache"><span class="chat-kind cache">CACHE</span>` +
        `<span class="chat-title">${esc(cacheBits.join(" · "))}</span></div>`
      : "";
    // W8: PRE / floor refusals / token reuse — cumulative SINCE THIS BOOT (the engine log has no
    // per-line timestamps, so nothing here is a rate). Feed B serves it; until hermes-health-api
    // restarts with the new code this row is simply absent (nulls, never zeros).
    const pf = activity.prefetch || {};
    let prefetchRow = "";
    if (pf && pf.pre_events !== undefined && pf.pre_events !== null) {
      const pb = [];
      pb.push(`PRE ${pf.pre_hits}/${pf.pre_events} hits · touch p50 ${pf.pre_touch_p50_ms ?? "?"}ms p90 ${pf.pre_touch_p90_ms ?? "?"}ms max ${pf.pre_touch_max_ms ?? "?"}ms`);
      const red = (pf.skip_parking_refusals ?? 0) > 0;
      pb.push(`${pf.skip_parking_refusals}/${pf.park_attempts} park refusals (floor ${pf.floor_mib} MiB)${red ? " — LIVE BUG" : ""}`);
      if (pf.reuse_share_pct !== null && pf.reuse_share_pct !== undefined) {
        pb.push(`reuse ${pf.reuse_share_pct}% · cold ${pf.cold_reads_n} (boot ${pf.cold_by_cause?.boot_cold ?? "?"}/other ${pf.cold_by_cause?.unknown ?? "?"})`);
      }
      if (pf.boot_started_bkk) pb.push(`since boot ${pf.boot_started_bkk}`);
      prefetchRow = `<div class="chat-row chat-prefetch${red ? " chat-refusal-alert" : ""}"><span class="chat-kind prefetch">PRE</span>` +
        `<span class="chat-title">${esc(pb.join(" · "))}</span></div>`;
    }
    $(`inference-chats`).innerHTML = [chatHtml.join(""), cacheRow, prefetchRow, internalHtml, clockHtml].filter(Boolean).join("")
      || '<span class="hint">No chat is waiting on the model right now.</span>';
  $("inference-slots").innerHTML = (activity.slots || []).map((slot) => {
    const busy = slot.is_processing === true;
    // Each slot reports its own phase and progress: both can be busy concurrently.
    const slotPhase = inferencePhaseLabel(slot.phase);
    // The engine names the per-slot phase "reading" (never "prefilling"), and the API leaves
    // `slot.percent` null, so the progress bar never filled and a reading slot claimed
    // "prefill complete". Owner report 2026-11-11: "the bar doesn't work ... same token count".
    const slotPhaseRaw = String(slot.phase || "").toLowerCase();
    const isReading = busy && (slotPhaseRaw === "reading" || slotPhaseRaw === "prefilling");
    const readingSlot = progress && (progress.slot_id == null || progress.slot_id === slot.id);
    const livePercent = progress && Number(progress.percent);
    const percent = !busy
      ? (typeof slot.prompt_tokens === "number" && slot.prompt_tokens > 0 ? 100 : null)
      : isReading
        ? (Number.isFinite(livePercent) ? Math.max(0, Math.min(100, livePercent)) : null)
        : 100;
    const context = typeof slot.n_ctx === "number" ? slot.n_ctx.toLocaleString() : "—";
    const count = value => typeof value === "number" ? value.toLocaleString() : "—";
    // The measured prefill rate/ETA belong to the headline reader only - label them as such.
    const measured = isReading && readingSlot;
    const rateText = measured && progress.rate_tokens_per_second ? ` · ${progress.rate_tokens_per_second} tok/s` : "";
    const etaText = measured && progress.eta_seconds != null ? ` · ETA ${Math.ceil(progress.eta_seconds)} s` : "";
    // What is using this slot: client, session title, Hindsight operation. The API's
    // null means "not resolvable" → "unknown"; null hindsight/session means
    // "does not apply" (e.g. Hindsight driving it, or slot idle) → omitted.
    const clientText = busy ? (slot.client ?? "unknown") : null;
    const slotIsCurrentSession = busy && slot.session_title != null;
    const opText = busy && slot.hindsight_operation ? slot.hindsight_operation : null;
    // A generating slot has already finished its prefill, so showing processed/total there
    // reads like a stalled prefill. Only a prefilling slot gets the live ratio.
    const tokenText = !busy
      ? (deferredCount > 0
        ? `idle while ${deferredCount} request${deferredCount === 1 ? "" : "s"} wait — handover: the prompt reader is busy`
          + (typeof slot.prompt_tokens === "number" && slot.prompt_tokens > 0 ? ` · holds ${count(slot.prompt_tokens)} tokens` : "")
        : (typeof slot.prompt_tokens === "number" && slot.prompt_tokens > 0 ? `no active request · holds ${count(slot.prompt_tokens)} tokens` : "no active request"))
      : isReading
        ? (progress && Number(progress.total) > 0
          ? `${count(progress.processed)} / ${count(progress.total)} prompt tokens${rateText}${etaText}`
          // The engine reports prompt_read/prompt_total as null between chunk reads (measured
          // 2026-11-11: 114,814 then null three seconds later). Rendering that as "0 / 0" reads
          // like a broken counter, so say what it is.
          : "reading the prompt… (the engine reports no ratio between chunks)")
        : `holds ${count(slot.prompt_tokens)} tokens · prefill complete`;
    return `<article ${diagnosticAttributes(`inference-slot-${slot.id}`, {
      title: `Inference slot ${slot.id}`,
      status: busy ? "unhealthy" : "healthy",
      label: busy ? `Busy · ${phase}` : (deferredCount > 0 ? "Idle · handover" : "Idle"),
      summary: activity.summary,
      evidence: [
        `Context ${context} tokens`,
        busy ? `Task ${slot.task_id ?? "—"}` : "No active task",
        `Client: ${clientText}`,
        slot.hindsight_operation ? `Hindsight operation: ${opText}` : null,
        slotIsCurrentSession ? `Hermes session: ${esc(slot.session_title)}` : null,
        progress ? `Prompt ${progress.processed} / ${progress.total} tokens (${progress.percent}%), ${progress.cached} cached` : "No prompt in progress",
        generation ? `Generated so far ${generation.generated_tokens} tokens at ${generation.decode_tokens_per_second} tok/s (task ${generation.task_id})` : "No live decode rate reported",
        `Serving queue: ${queue.processing ?? "—"} processing, ${queue.deferred ?? "—"} deferred`,
        `Connected client: ${clients}`,
        promptCacheEvidence,
        hindsight.status === "healthy"
          ? `Hindsight: ${hindsight.processing} processing, ${hindsight.pending} pending, ${hindsight.failed} failed of last ${hindsight.sampled}`
          : "Hindsight queue unavailable",
      ],
      logs: [rawPayload],
      actions: [
        "Read-only panel: it reports the serving state and never changes it.",
        "Foreground requests get the next available slot; running requests finish normally.",
        "Rates are the server's own reported figures from the live 2 s sample, not per-process CUDA utilisation.",
      ],
      source: "Hermes health API /v1/health (Accept: application/vnd.clara.gpu+json) · 2 s sample",
      updated_at: generated,
    })} class="gpu-device health-clickable">
      <div class="gpu-device-head"><strong>Slot ${esc(slot.id)} · context ${esc(context)}</strong>${badge(busy ? "unhealthy" : (deferredCount > 0 ? "neutral" : "healthy"), busy ? `Busy · ${slotPhase}` : (deferredCount > 0 ? "Idle · handover" : "Idle"))}</div>
      <div class="bar gpu-activity-bar" aria-label="${percent == null ? "No prompt in progress" : `${percent} percent of the prompt processed`}"><span style="width:${percent ?? 0}%"></span></div>
      <div class="gpu-device-detail"><span>${busy ? (slot.session_title ? `Session: ${esc(slot.session_title)}` : (typeof slot.generated === "number" ? `Generated ${esc(slot.generated.toLocaleString())} tokens` : "Session not tagged by the engine")) : (deferredCount > 0 ? "Handover — slot free, not scheduling" : "No active request")}</span><span>${esc(tokenText)}</span><span>${busy && typeof slot.tok_s === "number" ? `${esc(slot.tok_s.toFixed(1))} tok/s` : ""}</span><span>${esc(clientText ?? `Client: unknown`)}</span>${slot.hindsight_operation ? `<span>Hindsight: ${esc(opText)}</span>` : ""}</div>
    </article>`;
  }).join("")
    // The engine is restarting: there is no live slot state, and the last known one
    // must not be drawn as if it were current.
    + (restarting ? `<span class="hint">The engine is restarting - the slot state is not live.`
      + (Number.isFinite(Number(activity.last_seen_age_seconds)) ? ` Last live sample ${Number(activity.last_seen_age_seconds).toFixed(0)}s ago.` : "")
      + `</span>` : "");
  renderInferenceRequestHistory(activity.request_capture);
  const rows = [["What it is doing now", activity.summary], ["Connected client", clients]];
  if (progress) {
    let prefillLine = `${progress.processed.toLocaleString()} / ${progress.total.toLocaleString()} tokens · ${progress.percent}% processed`;
    if (progress.rate_tokens_per_second) prefillLine += ` at ${progress.rate_tokens_per_second} tok/s`;
    if (progress.eta_seconds != null) prefillLine += ` · ETA ${Math.ceil(progress.eta_seconds)} s`;
    if (progress.slot_id != null) prefillLine += ` (slot ${progress.slot_id})`;
    if (progress.cached) prefillLine += ` · ${progress.cached.toLocaleString()} tokens reused from cache`;
    rows.push(["Prefill progress", prefillLine]);
  }
  // Every busy slot, not just the headline one.
  (activity.slots || []).filter((slot) => slot.is_processing).forEach((slot) => {
    const label = slot.phase === "prefilling" && typeof slot.percent === "number"
      ? `Prefilling ${slot.percent}%` : inferencePhaseLabel(slot.phase);
    rows.push([`Slot ${slot.id}`, `Task ${slot.task_id ?? "—"} · ${label} · ${(slot.prompt_processed || 0).toLocaleString()} / ${(slot.prompt_total || 0).toLocaleString()} tokens`]);
  });
  if (generation) {
    rows.push(["Generated so far", `${generation.generated_tokens.toLocaleString()} tokens · ${generation.decode_tokens_per_second} tok/s (task ${generation.task_id})`]);
  }
  if (activity.last_prefill) {
    rows.push(["Last completed prefill", `${activity.last_prefill.prefill_tokens_per_second} tok/s on ${activity.last_prefill.prompt_tokens.toLocaleString()} tokens`]);
  }
  // promptCacheEvidence was computed just before the slot cards rendered (their
  // dialogs quote it); derive the short row label from the parsed fields here.
  const promptCacheNow = activity.prompt_cache || {};
  rows.push(["Prompt cache (RAM)", promptCacheNow.status === "healthy"
    ? `${(promptCacheNow.mib / 1024).toFixed(1)} GiB · ${promptCacheNow.prompts ?? "unknown"} prompts`
      + (typeof promptCacheNow.limit_mib === "number" ? ` of ${(promptCacheNow.limit_mib / 1024).toFixed(0)} GiB` : " · no limit")
    : "unknown"]);
  // "Served" is the engine's own throughput INCLUDING tokens that never left the cache. It is not a
  // decode or prefill rate and must read as such, so it gets its own labelled row on the card in
  // addition to the hourly buckets. Same formula the API uses per bucket:
  // (prompt + output) / ((prefill_ms + decode_ms) / 1000). The card prefers the API's own `served`
  // block (engine totals, since engine start); when that is missing it falls back to this sample's
  // buckets so the row cannot disagree with the window note beside it.
  const servedBlock = (typeof activity.served === "object" && activity.served) ? activity.served : {};
  const servedAgg = aggHourly(Array.isArray((activity.history || {}).hourly) ? activity.history.hourly : [], "0000");
  const servedWindow = Array.isArray((activity.history || {}).hourly) ? (activity.history.hourly[0] || {}).hour : null;
  const servedFromEngine = servedBlock.served_tok_s != null;
  const servedTok = servedFromEngine
    ? (Number(servedBlock.prompt_tokens_total || 0) + Number(servedBlock.output_tokens || 0))
    : (servedAgg ? servedAgg.prompt + servedAgg.output : 0);
  rows.push(["Served (incl. cache)", servedFromEngine
    ? `${servedBlock.served_tok_s} tok/s · ${humanTokens(servedTok)} tok total · counts cached prompt tokens · since engine start`
    : (servedAgg && servedAgg.served_tok_s != null
        ? `${servedAgg.served_tok_s} tok/s · ${humanTokens(servedTok)} tok total · counts cached prompt tokens · since ${servedWindow || "first bucket"}`
        : "no token totals in this sample yet")]);
  rows.push(["Serving queue", `${queue.processing ?? "—"} processing · ${queue.deferred ?? "—"} deferred`]);
  const admission = activity.admission_queue || {};
  if (admission.status === "healthy") {
    rows.push(["Priority queue", `${admission.foreground_waiting ?? "—"} other requests · ${admission.hindsight_waiting ?? "—"} Hindsight requests waiting`]);
    rows.push(["Hindsight slot policy", `Daytime ${admission.daytime_hours_bangkok ?? "—"} Bangkok: up to ${admission.hindsight_daytime_shared_limit ?? "—"} alongside other work; all idle slots when available · night/digest ${admission.hindsight_night_limit ?? "—"}`]);
  }
  rows.push(["Waiting for inference", admission.status === "healthy" ? `${admission.waiting} queued / ${admission.capacity} capacity · ${admission.discipline} · max ${admission.max_wait_seconds}s` : "Queue status unavailable"]);
  // Nothing in this next block is live. Launch flags, pack paths, context size, KV type, layer
  // split, GPU topology, engine version, spec/MTP and the parking floor all move to the disclosure
  // at the bottom of the card, because a static number sitting beside live numbers gets read as a
  // live number. `flags` is the engine process's own command line, read by the health API.
  const server = activity.server || {};
  const flags = server.engine_flags || {};
  if (activity.session && typeof activity.session.title === "string") {
    const who = activity.session.profile ? ` (${activity.session.profile})` : "";
    rows.push([`Active Hermes session${who}`, activity.session.title || "unknown"]);
  }
  if (activity.hindsight_operation && activity.hindsight_operation.operation) {
    rows.push(["Hindsight operation", [activity.hindsight_operation.operation,
      activity.hindsight_operation.scope].filter(Boolean).join(" · ") || "unknown"]);
  }
  if (hindsight.status === "healthy") {
    rows.push(["Hindsight in flight", inFlight || "none"]);
    rows.push(["Hindsight operations", `${hindsight.processing} processing · ${hindsight.pending} pending · ${hindsight.failed} failed of last ${hindsight.sampled}`]);
  }
  // Everything below is fixed for the life of this run: launch flags, pack paths, weights on disk,
  // context size, KV type, slots/groups, layer split, VRAM reserve, GPU topology, engine version,
  // spec/MTP, the parking floor, and the VRAM the load allocated. It sits behind one disclosure so
  // a static number never reads as a live number. `flags` is the engine process's own command line.
  const staticRows = [];
  const srow = (label, value) => {
    if (value !== null && value !== undefined && value !== "") staticRows.push([label, String(value)]);
  };
  if (server.status === "healthy") {
    const perSlot = (activity.slots && activity.slots[0] && activity.slots[0].n_ctx)
      || server.context_per_slot || server.kv_unified_per_slot || null;
    srow("Model pack served", [server.pack, server.quant ? `quant ${server.quant}` : null].filter(Boolean).join(" · ") || null);
    srow("Weights on disk", [flags.native_gguf, flags.ple_gguf].filter(Boolean).join(" · ") || null);
    // The engine's own model string is the session default name, not the pack actually served. It
    // stays here, labelled as such, so nobody reads it as the serving quant.
    srow("Engine model name (session default)", server.model);
    srow("Engine version", server.engine_version);
    srow("Context per slot", perSlot ? `${Number(perSlot).toLocaleString()} tokens` : null);
    srow("Total configured context", server.context_size ? `${Number(server.context_size).toLocaleString()} tokens` : null);
    srow("KV format", server.kv ? String(server.kv).toUpperCase() : null);
    srow("Slots / groups", server.batch_slots != null ? `${server.batch_slots} / ${server.batch_groups ?? "auto"}` : null);
    // gpu_roles arrives as a string from the engine ("GPU0=main; helpers 1,2,3"), not an array.
    // `.join` on it throws and takes the whole card down, so the type is checked before joining.
    const roles = Array.isArray(server.gpu_roles) ? server.gpu_roles.join(" · ") : (server.gpu_roles || "");
    srow("GPU topology", server.gpu && server.gpu.length ? `GPU ${(server.gpu || []).join(", ")} · ${roles}` : null);
    srow("Layer split (launch flag)", flags.layer_split != null ? String(flags.layer_split) : null);
    srow("VRAM reserve (launch flag)", flags.vram_reserve_mib != null ? `${Number(flags.vram_reserve_mib).toLocaleString()} MiB` : null);
    srow("Speculative decode / MTP", [
      flags.spec != null ? `--spec ${flags.spec}` : null,
      flags.spec_min_p != null ? `min p ${flags.spec_min_p}` : null,
      server.drafting ? `drafting ${server.drafting}` : null,
      server.mtp_max != null ? `mtp_max ${server.mtp_max}` : null,
      flags.mtp ? `mtp ${flags.mtp}` : null,
    ].filter(Boolean).join(" · ") || null);
    srow("Expert cache mode (launch flag)", flags.expert_cache != null ? String(flags.expert_cache) : null);
    srow("Expert cache resident", server.expert_cache_mib != null
      ? `${Number(server.expert_cache_mib).toLocaleString()} MiB${server.expert_slots != null ? ` · ${Number(server.expert_slots).toLocaleString()} expert pairs` : ""}` : null);
    srow("Conversation cache budget", [
      flags.conversation_cache_mib != null ? `${Number(flags.conversation_cache_mib).toLocaleString()} MiB` : null,
      flags.conversation_cache_slots != null ? `${flags.conversation_cache_slots} conversations (the ceiling)` : null,
      flags.conversation_cache_min_free_mib != null ? `parking floor ${Number(flags.conversation_cache_min_free_mib).toLocaleString()} MiB` : null,
      flags.conversation_cache_park_gain != null ? `park gain ${flags.conversation_cache_park_gain}` : null,
    ].filter(Boolean).join(" · ") || null);
    srow("Lookup chain / pipeline windows", flags.lookup_chain != null || flags.pipeline_windows != null
      ? `lookup chain ${flags.lookup_chain ?? "—"} · pipeline windows ${flags.pipeline_windows ?? "—"}` : null);
    srow("PLE row cache (launch flag)", flags.ple_row_cache != null ? Number(flags.ple_row_cache).toLocaleString() : null);
    srow("Batch / micro-batch", server.batch_size != null ? `${server.batch_size} / ${server.ubatch_size ?? "—"} tokens` : null);
    srow("KV cache precision", server.cache_type_k ? `K ${server.cache_type_k} · V ${server.cache_type_v ?? "—"}` : null);
    srow("CPU expert layers", server.cpu_expert_layers == null ? null
      : Number(server.cpu_expert_layers) === 0 ? "0 · all expert layers on GPUs" : `${Number(server.cpu_expert_layers)} layers in CPU RAM`);
    srow("Attention / tensor split", server.flash_attention != null || server.tensor_split != null
      ? `flash-attn ${server.flash_attention ?? "—"} · tensor split ${server.tensor_split ?? "—"}` : null);
    srow("Weight loading mode", server.load_mode);
    srow("Pinned host buffers", server.pinned_host_buffers_requested === false ? "Disabled by config (pageable trial)"
      : server.pinned_host_buffers_requested === true ? "Default selection" : null);
    srow("Prompt cache flag", server.cache_ram != null ? `--cache-ram ${server.cache_ram}` : null);
    srow("Runtime container", server.container_name);
  }
  const vramStatic = activity.vram_budget || {};
  if (vramStatic.status === "healthy") {
    Object.entries(vramStatic.buffers || {}).forEach(([device, entries]) => {
      const parts = ["model", "kv", "recurrent", "compute"]
        .filter((kind) => typeof entries[kind] === "number")
        .map((kind) => `${kind} ${Math.round(entries[kind])}`);
      srow(`VRAM ${device} (allocated at load)`, `${parts.join(" · ")} = ${Math.round(entries.total_mib || 0)} MiB`);
    });
  }
  srow("Detail source", "engine launch flags (/proc) + engine /metrics · fixed until Strata restarts");
  $("inference-detail").innerHTML = rows.map(([label, value]) => `<div class="row"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join("")
    + (staticRows.length
        ? `<details class="static-detail"><summary>Engine detail — static for this run (${staticRows.length})</summary>`
          + staticRows.map(([label, value]) => `<div class="row"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join("")
          + `</details>`
        : "");
  renderCacheBars(activity);
  // A link straight into that conversation in the WebUI. Port 8787 answers on whichever host this
  // dashboard was loaded from (.36 on the LAN, .80 over the VPN), so the host comes from the page.
  // Token in/out by window: the cost-and-quality question ("does this box earn its keep?") needs
  // today and a long baseline side by side, not one cumulative figure.
  const tokens = (activity.tokens && activity.tokens.windows) || {};
  const tokenRow = (label, w) => w
    ? rows.push([label, `in ${humanTokens(w.in)} · out ${humanTokens(w.out)}`
                        + (w.cache_pct != null ? ` · ${w.cache_pct}% cached` : "")
                        + ` · ${w.sessions} sessions`])
    : null;
  tokenRow("Tokens today", tokens.today);
  tokenRow("Tokens 7 days", tokens["7d"]);
  tokenRow("Tokens 30 days", tokens["30d"]);
  tokenRow("Tokens all time", tokens.all);
  // Throughput: the mean and the median side by side. One 80k prompt read and twenty one-token turns
  // average into a figure that describes neither; the median is what an operator recognises.
  const rates = activity.rates || {};
  // Today: deltas since local midnight, not the boot-scoped cumulative — the engine may have
  // started yesterday, and a boot-scoped decode mean is dragged down by 1-token tool-call turns.
  const rtoday = rates.today || {};
  if (rtoday.samples) {
    rows.push(["Throughput · today",
      `decode ${rtoday.decode_tok_s ?? "—"} tok/s · prefill ${rtoday.prefill_tok_s ?? "—"} tok/s`
      + ` · ${humanTokens(rtoday.output_tokens || 0)} out`
      + (rtoday.reuse_pct != null ? ` · ${rtoday.reuse_pct}% reused` : "")]);
  } else {
    rows.push(["Throughput · today", "no samples yet"]);
  }
  const ravg = rates.avg || {}, rmed = rates.median || {};
  if (ravg.decode_tok_s != null || rmed.decode_tok_s != null) {
    rows.push(["Throughput · average",
      `decode ${ravg.decode_tok_s ?? "—"} tok/s · prefill ${ravg.prefill_tok_s ?? "—"} tok/s`
      + (ravg.reuse_pct != null ? ` · ${ravg.reuse_pct}% reused` : "")]);
    rows.push(["Throughput · median",
      `decode ${rmed.decode_tok_s ?? "—"} tok/s · prefill ${rmed.prefill_tok_s ?? "—"} tok/s`
      + (rates.samples ? ` · last ${rates.samples} requests` : "")]);
  }
  // Hindsight: an absent card reads as "fine". Say down/up and the queue counts.
  const hs = activity.hindsight || {};
  if (hs.status) {
    rows.push(["Hindsight",
      hs.status === "healthy"
        ? `up · ${hs.processing ?? 0} processing · ${hs.pending ?? 0} pending · ${hs.failed ?? 0} failed of ${hs.sampled ?? "—"}`
        : `down (${hs.status}${hs.error ? ": " + hs.error : ""})`]);
  }
  const liveSession = activity.session || {};
  if (liveSession.session_id) {
    const href = `http://${location.hostname}:8787/?session_id=${encodeURIComponent(liveSession.session_id)}`;
    $("inference-detail").insertAdjacentHTML("beforeend",
      `<div class="row"><span>Open in WebUI</span><strong><a href="${esc(href)}" target="_blank" rel="noopener noreferrer">`
      + `open “${esc(liveSession.title || liveSession.session_id)}” on 8787 &rarr;</a></strong></div>`);
  }
  renderHindsightControls(sample.hindsight_control || {});
}

function renderInferenceRequestHistory(capture) {
  const target = $("inference-request-history");
  if (!capture || capture.status !== "healthy") {
    target.innerHTML = '<p class="hint">Request text is unavailable. Live slot telemetry does not include the request or generated text; only requests routed through the capture path can appear here.</p>';
    return;
  }
  const requests = Array.isArray(capture.requests) ? capture.requests.slice(0, 12) : [];
  if (!requests.length) {
    target.innerHTML = '<p class="hint">No captured requests in the retained window.</p>';
    return;
  }
  target.innerHTML = requests.map((item) => {
    const slotLabel = Number.isInteger(item.slot_id) ? `Slot ${item.slot_id}` : "Slot unassigned";
    const statusLabel = ({in_progress: "Awaiting response", completed: "Complete", tool_call: "Tool call", error: "Request error", interrupted: "Interrupted", incomplete: "Incomplete", reasoning_omitted: "Reasoning fields omitted"})[item.status] || "Status unavailable";
    const timestamp = item.started_at ? new Date(item.started_at).toLocaleString() : "Time unavailable";
    const requestId = typeof item.request_id === "string" ? item.request_id.slice(0, 8) : "request";
    const visibleInput = typeof item.visible_input === "string" && item.visible_input.length
      ? item.visible_input : "No visible user text was captured.";
    let visibleOutput = typeof item.visible_output === "string" && item.visible_output.length
      ? item.visible_output : "No completed assistant text is available.";
    if (item.status === "in_progress") visibleOutput = "Awaiting response…";
    const taskLabel = Number.isInteger(item.task_id) ? ` · task ${item.task_id}` : "";
    return `<article class="inference-request-card"><div class="inference-request-head"><strong>${esc(slotLabel)}${esc(taskLabel)} · ${esc(statusLabel)}</strong><time title="Capture ${esc(requestId)}">${esc(timestamp)}</time></div><div class="inference-request-pair"><section><h4>Input</h4><pre class="inference-request-text">${esc(visibleInput)}</pre></section><section><h4>Generated output</h4><pre class="inference-request-text">${esc(visibleOutput)}</pre></section></div></article>`;
  }).join("");
}


// --- Usage and attribution -------------------------------------------------
// The health payload carries usage_attribution: which processes hold host RAM, where
// the engine's VRAM went, and the engine's own throughput counters. Every field may be
// missing and the whole block may be absent, so each reading is guarded and shown as
// "—" rather than guessed or left undefined.
const USAGE_HISTORY_LIMIT = 180; // ~15 minutes of the 5 s live tick
const usageHistory = [];
let usageSnapshot = null; // {memory, vram, engine, capturedAt} from the newest reading

const usageNumber = (value, digits = 0) => typeof value === "number" && Number.isFinite(value)
  ? value.toLocaleString([], {minimumFractionDigits: digits, maximumFractionDigits: digits})
  : "—";
const usagePercentOf = (part, whole) => Number.isFinite(Number(part)) && Number.isFinite(Number(whole)) && Number(whole) > 0
  ? Number(part) / Number(whole) * 100
  : null;
const usageClamp = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(100, number)) : null;
};

// Remember the newest reading for the history tick. The full health payload carries it
// today; a live sample that ever carries the same block is accepted the same way.
function captureUsage(payload) {
  const block = payload && typeof payload === "object" ? payload.usage_attribution : null;
  if (!block || typeof block !== "object") return false;
  usageSnapshot = {
    memory: block.memory && typeof block.memory === "object" ? block.memory : {},
    vram: block.vram && typeof block.vram === "object" ? block.vram : {},
    engine: block.engine && typeof block.engine === "object" ? block.engine : {},
    capturedAt: Date.now(),
  };
  return true;
}

function usageUnavailable(message) {
  const status = $("usage-status");
  if (status) { status.className = "badge danger"; status.textContent = "Unavailable"; }
  const updated = $("usage-updated");
  if (updated) updated.textContent = message;
  const host = $("usage-attribution");
  // Never show an old reading as current; the history chart keeps its own samples.
  if (host && message) host.innerHTML = `<p class="hint">Usage attribution is unavailable: ${esc(message)}</p>`;
}

function renderUsageAttribution(data) {
  const host = $("usage-attribution");
  const status = $("usage-status");
  const updated = $("usage-updated");
  if (!host || !status || !updated) return;
  const block = data && data.usage_attribution;
  const generated = data && data.generated_at ? new Date(data.generated_at).toLocaleString() : "—";
  if (!block || typeof block !== "object") {
    status.className = "badge disabled";
    status.textContent = "No usage readings";
    updated.textContent = `${generated} · the health payload carried no usage attribution block`;
    host.innerHTML = '<p class="hint">The health collector has not published usage attribution yet. Nothing here is estimated.</p>';
    return;
  }
  captureUsage(data);
  const memory = block.memory || {};
  const vram = block.vram || {};
  const engine = block.engine || {};

  // Memory consumers: horizontal bars in the page's existing .bar style.
  const usedPercent = usagePercentOf(memory.used_mb, memory.total_mb);
  const consumers = (Array.isArray(memory.top) ? memory.top : [])
    .filter((item) => item && typeof item === "object" && (item.name != null || Number.isFinite(Number(item.rss_mb))))
    .slice(0, 8)
    .map((item) => {
      const share = usageClamp(item.pct_of_used);
      return `<div class="usage-consumer">
        <div class="usage-consumer-head"><strong>${esc(item.name ?? "Unnamed process")}</strong><span>${usageNumber(item.rss_mb, 1)} MB · ${share == null ? "share of used unknown" : `${usageNumber(share, 1)}% of used`}</span></div>
        <div class="bar usage-bar" aria-label="${esc(item.name ?? "process")} share of used memory"><span style="width:${share ?? 0}%"></span></div>
      </div>`;
    }).join("");
  const memoryCard = `<article ${diagnosticAttributes("usage-memory", {
    title: "Host memory consumers", status: percentState(usedPercent), label: stateLabel(percentState(usedPercent)),
    summary: `Used ${usageNumber(memory.used_mb, 1)} of ${usageNumber(memory.total_mb, 1)} MB${usedPercent == null ? "" : ` (${usageNumber(usedPercent, 1)}%)`}. The largest holder is listed first.`,
    evidence: [
      `Total: ${usageNumber(memory.total_mb, 1)} MB`,
      `Used: ${usageNumber(memory.used_mb, 1)} MB`,
      `Available: ${usageNumber(memory.available_mb, 1)} MB`,
      ...(Array.isArray(memory.top) ? memory.top.map((item) => `${item?.name ?? "process"}: ${usageNumber(item?.rss_mb, 1)} MB (${usageNumber(item?.pct_of_used, 1)}% of used)`) : []),
    ].filter(Boolean),
    actions: statusClass(percentState(usedPercent)) === "healthy" ? ["No action required; watch which process grows."] : ["Open the largest consumer above before restarting anything.", "The Strata pinned expert arena in host RAM is intentional; free memory by stopping lower-priority services first."],
    source: "Hermes health API usage_attribution.memory", updated_at: generated,
  })} class="card health-clickable usage-full">
    <div class="card-head"><h3>Memory consumers</h3>${badge(percentState(usedPercent), usedPercent == null ? "Readings incomplete" : `${usageNumber(usedPercent, 1)}% used`)}</div>
    ${consumers || '<p class="hint">No per-process readings were reported.</p>'}
    <div class="rows"><div class="row"><span>Total / used</span><strong>${usageNumber(memory.total_mb, 1)} MB · ${usageNumber(memory.used_mb, 1)} MB used</strong></div><div class="row"><span>Available</span><strong>${usageNumber(memory.available_mb, 1)} MB</strong></div></div>
  </article>`;

  const vramCard = `<article ${diagnosticAttributes("usage-vram", {
    title: "VRAM and host arena attribution", status: "neutral", label: stateLabel("neutral"),
    summary: "Where the engine's expert cache and pinned host arena sit. Engine readback; nothing is estimated.",
    evidence: [
      `Expert cache: ${usageNumber(vram.expert_cache_mib)} MiB`,
      `Expert slots: ${usageNumber(vram.expert_slots)}`,
      `VRAM free: ${usageNumber(vram.vram_free_mib)} MiB`,
      `Pinned host arena: ${usageNumber(vram.arena_mib)} MiB`,
      `Batch slots: ${usageNumber(vram.batch_slots)}`,
      `KV precision: ${vram.kv ?? "unknown"}`,
    ],
    actions: ["Read-only attribution: it reports where the engine put its working sets.", "Near-zero VRAM free is the tuned ~95% residency state; check it before adding context or slots."],
    source: "Hermes health API usage_attribution.vram", updated_at: generated,
  })} class="card health-clickable">
    <div class="card-head"><h3>VRAM</h3>${badge("neutral", "Engine readback")}</div>
    <div class="rows"><div class="row"><span>Expert cache</span><strong>${usageNumber(vram.expert_cache_mib)} MiB</strong></div><div class="row"><span>VRAM free</span><strong>${usageNumber(vram.vram_free_mib)} MiB</strong></div><div class="row"><span>Pinned host arena</span><strong>${usageNumber(vram.arena_mib)} MiB</strong></div></div>
    <div class="gpu-device-detail usage-facts"><span>Batch slots ${esc(usageNumber(vram.batch_slots))}</span><span>KV ${esc(String(vram.kv ?? "—").toUpperCase())}</span><span>Expert slots ${esc(usageNumber(vram.expert_slots))}</span></div>
  </article>`;

  const engineCard = `<article ${diagnosticAttributes("usage-engine", {
    title: "Engine throughput counters", status: "neutral", label: stateLabel("neutral"),
    summary: "The server's own reported rates and cumulative counters, not per-process CUDA utilisation.",
    evidence: [
      `Requests: ${usageNumber(engine.requests)}`,
      `Prompt tokens: ${usageNumber(engine.prompt_tokens)}`,
      `Output tokens: ${usageNumber(engine.output_tokens)}`,
      `Prefill: ${usageNumber(engine.prefill_tok_s, 1)} tok/s`,
      `Decode: ${usageNumber(engine.decode_tok_s, 1)} tok/s`,
      `Draft acceptance: ${usageNumber(engine.draft_accept_pct, 1)}%`,
      `Cache reuse: ${usageNumber(engine.cache_reuse_pct, 1)}%`,
    ],
    actions: ["Rates are figures the server reports for its own work; idle gaps leave them blank.", "Low cache reuse means repeated prefixes are not hitting the prompt cache."],
    source: "Hermes health API usage_attribution.engine", updated_at: generated,
  })} class="card health-clickable">
    <div class="card-head"><h3>Engine throughput</h3>${badge("neutral", "Server counters")}</div>
    <div class="rows"><div class="row"><span>Prefill</span><strong>${usageNumber(engine.prefill_tok_s, 1)} tok/s</strong></div><div class="row"><span>Decode</span><strong>${usageNumber(engine.decode_tok_s, 1)} tok/s</strong></div><div class="row"><span>Draft acceptance</span><strong>${usageNumber(engine.draft_accept_pct, 1)}%</strong></div><div class="row"><span>Cache reuse</span><strong>${usageNumber(engine.cache_reuse_pct, 1)}%</strong></div></div>
    <div class="gpu-device-detail usage-facts"><span>${esc(usageNumber(engine.requests))} requests</span><span>${esc(usageNumber(engine.prompt_tokens))} prompt tokens</span><span>${esc(usageNumber(engine.output_tokens))} output tokens</span></div>
  </article>`;

  host.innerHTML = memoryCard + vramCard + engineCard;
  status.className = "badge healthy";
  status.textContent = "Live · health payload";
  updated.textContent = `Updated ${generated}`;
}

// Push one sample per live tick. A reading older than the health interval stops the
// buffer instead of repeating stale values, so the chart shows a gap rather than a lie.
function recordUsageTick(sample) {
  captureUsage(sample);
  if (!usageSnapshot || Date.now() - usageSnapshot.capturedAt > 45000) return;
  const memory = usageSnapshot.memory;
  const engine = usageSnapshot.engine;
  const usedPercent = usagePercentOf(memory.used_mb, memory.total_mb);
  // A null/absent rate is a gap in the line, never a zero: the engine reports null when
  // it has nothing to measure.
  const decode = typeof engine.decode_tok_s === "number" ? engine.decode_tok_s : NaN;
  usageHistory.push({
    ts: Math.floor(Date.now() / 1000),
    memory_pct: usedPercent == null ? NaN : usedPercent,
    usage_decode_tok_s: Number.isFinite(decode) ? decode : NaN,
  });
  while (usageHistory.length > USAGE_HISTORY_LIMIT) usageHistory.shift();
  renderUsageHistory();
}

const usageSeries = [
  {key: "memory_pct", label: "Memory used %"},
  {key: "usage_decode_tok_s", label: "Engine decode tok/s"},
];

function renderUsageHistory() {
  drawChart("usage-history-chart", usageHistory, usageSeries, {
    minimumMaximum: 100,
    formatValue: (value) => `${Math.round(value)}`,
  });
  legend("usage-history-legend", usageSeries);
}

// slot_history travels in both health payloads, but only the 2 s live GPU sample renders
// it (renderGpuLive). The minute-scale health payload is never used here, so it cannot
// overwrite these charts. The last sample window is kept so a window resize can redraw
// the same real samples without waiting for the next tick.
const slotRateKey = /^slot(\d+)_tok_s$/;
let lastSlotWindow = {points: [], slots: []};
let lastSlotHistory = [];
const rateNumber = (value) => typeof value === "number" && Number.isFinite(value) ? value : NaN;

// Slot keys are read from the payload, not hardcoded: the engine reports as many
// slotN_tok_s keys as it has batch slots, so a 4-slot engine plots slot0…slot3.
function buildSlotWindow(history) {
  const samples = (Array.isArray(history) ? history : []).slice(-1800);
  const slots = Array.from(new Set(samples.flatMap((sample) => Object.keys(sample)
    .map((key) => key.match(slotRateKey)?.[1])
    .filter((index) => index != null))))
    .sort((left, right) => Number(left) - Number(right));
  const points = samples.map((sample) => {
    const point = {ts: sample.ts, prefill: rateNumber(sample.prefill_tok_s)};
    slots.forEach((index) => { point[`slot${index}`] = rateNumber(sample[`slot${index}_tok_s`]); });
    // Average per ACTIVE slot: a null slot is not decoding and is excluded from the mean.
    // When no slot is decoding the average is NaN, which drawChart draws as a gap, never 0.
    const active = slots.map((index) => point[`slot${index}`]).filter(Number.isFinite);
    point.avg_decode = active.length ? active.reduce((total, value) => total + value, 0) / active.length : NaN;
    return point;
  });
  return {points, slots};
}

function renderSlotHistory(history) {
  lastSlotWindow = buildSlotWindow(history);
  const {points, slots} = lastSlotWindow;
  const slotSeries = slots.map((index) => ({key: `slot${index}`, label: `Slot ${index} decode`}));
  drawChart("slot-throughput-chart", points, slotSeries, {
    minimumMaximum: 1,
    formatValue: (value) => `${value.toFixed(1)}`,
  });
  legend("slot-throughput-legend", slotSeries);
  const prefillSeries = [{key: "prefill", label: "Prefill tok/s"}];
  drawChart("prefill-chart", points, prefillSeries, {
    minimumMaximum: 1,
    formatValue: (value) => `${Math.round(value)}`,
  });
  legend("prefill-legend", prefillSeries);
  renderEngineThroughput(points);
}

// kanban t_0c4cd846: Engine throughput history, 24 hourly buckets. The buckets are booked
// server-side into engine-hourly.json from the exact same totals delta as rates.today
// (same baseline, same restart discipline) and arrive on the live sample as
// inference_activity.history.hourly — this client only plots them, it tracks nothing.
let lastHourlyBuckets = [];
let hourlyWindowHours = 24;
const hourKeyOf = (date) => {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}`;
};
function fillHourlyRange(buckets) {
  // Hours with no bucket must read as gaps, not zeros: expand the sparse server list into
  // every hour between the oldest bucket and the current hour, keeping the server values.
  if (!buckets.length) return [];
  const byKey = new Map(buckets.map((b) => [b.hour, b]));
  const keys = buckets.map((b) => b.hour).filter((key) => typeof key === "string").sort();
  let first = keys[0];
  let last = keys[keys.length - 1];
  const nowKey = hourKeyOf(new Date());
  if (nowKey > last) last = nowKey;
  const out = [];
  const cursor = new Date(`${first}:00:00`);
  for (;;) {
    const key = hourKeyOf(cursor);
    out.push(byKey.get(key) || {hour: key, empty: true});
    if (key >= last) break;
    cursor.setTime(cursor.getTime() + 3600000);
  }
  return out;
}
function aggHourly(buckets, cutoffKey) {
  const inWindow = buckets.filter((b) => typeof b.hour === "string" && b.hour >= cutoffKey);
  if (!inWindow.length) return null;
  const sum = (key) => inWindow.reduce((total, b) => total + (Number(b[key]) || 0), 0);
  const output = sum("output"), prompt = sum("prompt"), reused = sum("reused");
  const requests = sum("requests"), decodeMs = sum("decode_ms"), prefillMs = sum("prefill_ms");
  return {
    buckets: inWindow.length, output, prompt, reused, requests,
    decode_tok_s: decodeMs > 0 ? Math.round((output / (decodeMs / 1000)) * 10) / 10 : null,
    prefill_tok_s: prefillMs > 0 ? Math.round((Math.max(0, prompt - reused) / (prefillMs / 1000)) * 10) / 10 : null,
    served_tok_s: (decodeMs + prefillMs) > 0 ? Math.round(((prompt + output) / ((decodeMs + prefillMs) / 1000)) * 10) / 10 : null,
  };
}
function hourlyWindowCutoff(hours) {
  if (!hours) { const midnight = new Date(); midnight.setHours(0, 0, 0, 0); return hourKeyOf(midnight); }
  return hourKeyOf(new Date(Date.now() - hours * 3600000));
}
const hourlyAggText = (agg) => agg
  ? `decode ${agg.decode_tok_s ?? "—"} tok/s · prefill ${agg.prefill_tok_s ?? "—"} tok/s · served ${agg.served_tok_s ?? "—"} tok/s · ${humanTokens(agg.output)} out · ${humanTokens(agg.prompt)} in · ${agg.requests} requests`
  : "no buckets in this window yet";
function drawHourlyCharts() {
  const points = fillHourlyRange(lastHourlyBuckets).map((bucket) => ({
    ts: Date.parse(`${bucket.hour}:00:00`) / 1000,
    label: bucket.hour.slice(11) + "h",
    decode: bucket.empty ? NaN : Number(bucket.decode_tok_s ?? 0),
    prefill: bucket.empty ? NaN : Number(bucket.prefill_tok_s ?? 0),
  }));
  drawChart("engine-hourly-decode-chart", points, [{key: "decode", label: "Decode tok/s"}],
    {bar: true, minimumMaximum: 1, formatValue: (value) => rateText(value)});
  drawChart("engine-hourly-prefill-chart", points, [{key: "prefill", label: "Prefill tok/s"}],
    {bar: true, minimumMaximum: 1, formatValue: (value) => humanTokens(value)});
  legend("engine-hourly-decode-legend", [{label: "Decode tok/s (hourly bars)"}]);
  legend("engine-hourly-prefill-legend", [{label: "Prefill tok/s (hourly bars)"}]);
  const windowLabel = hourlyWindowHours ? `${hourlyWindowHours}h` : "today";
  const windowAgg = aggHourly(lastHourlyBuckets, hourlyWindowCutoff(hourlyWindowHours));
  $("engine-hourly-window-note").textContent = `Window ${windowLabel} · ${hourlyAggText(windowAgg)}`;
  const serviceAgg = aggHourly(lastHourlyBuckets, "0000");
  $("engine-hourly-service-note").textContent = `Service total (buckets kept 24 h) · ${hourlyAggText(serviceAgg)}`;
}
function renderHourlyHistory(sample) {
  const activity = (sample && sample.inference_activity) || {};
  const hourly = activity.history && activity.history.hourly;
  lastHourlyBuckets = Array.isArray(hourly) ? hourly : [];
  drawHourlyCharts();
}

// Window average and peak are computed from the samples actually plotted on this card.
function plottedWindow(points, key) {
  const values = points.map((point) => point[key]).filter(Number.isFinite);
  return {
    samples: values.length,
    average: values.length ? values.reduce((total, value) => total + value, 0) / values.length : null,
    peak: values.length ? Math.max(...values) : null,
  };
}

const rateText = (value) => value >= 100 ? String(Math.round(value)) : value.toFixed(1);

function annotateSeries(series, points) {
  return series.map((item) => {
    const window = plottedWindow(points, item.key);
    const suffix = window.samples
      ? ` · window avg ${rateText(window.average)} · peak ${rateText(window.peak)} tok/s`
      : " · no samples yet";
    return {...item, label: `${item.label}${suffix}`};
  });
}

const engineDecodeSeries = [{key: "avg_decode", label: "Avg decode tok/s (per active slot)"}];
const enginePrefillSeries = [{key: "prefill", label: "Avg prefill tok/s"}];

// Strata occasionally reports a burst rate that is an order of magnitude above its own
// steady state (a 17767 tok/s sample against a 20-35 tok/s median in the live window).
// Auto-scaling to that peak flattens the whole series to the floor, so the axis caps at
// the 99th percentile when a handful of bursts would otherwise dominate — the cap is
// labelled on the card and the off-scale samples are marked as ticks, never dropped.
function engineAxis(values) {
  if (!values.length) return {maximum: 1, capped: false, offScale: 0, peak: null};
  const sorted = [...values].sort((left, right) => left - right);
  const peak = sorted[sorted.length - 1];
  const percentile99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))];
  const capped = peak > Math.max(4, percentile99 * 4);
  return {
    maximum: capped ? Math.ceil(percentile99 * 1.1) : peak,
    capped,
    offScale: capped ? sorted.filter((value) => value > Math.ceil(percentile99 * 1.1)).length : 0,
    peak,
  };
}

// Off-scale ticks are drawn on the same canvas after drawChart, at the sample's own x
// position just above the top axis line, so a capped sample is still visible.
function markOffScale(canvasId, points, key, maximum) {
  if (!points.length) return;
  const canvas = $(canvasId);
  const context = canvas.getContext("2d");
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(300, canvas.clientWidth);
  const height = Math.max(180, canvas.clientHeight);
  const plot = {left: 48, right: width - 14, top: 16, bottom: height - 30};
  const start = Number(points[0].ts);
  const end = Number(points[points.length - 1].ts);
  const span = Math.max(1, end - start);
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.fillStyle = palette[0];
  points.forEach((point) => {
    const value = point[key];
    if (!Number.isFinite(value) || value <= maximum) return;
    const x = plot.left + (Number(point.ts) - start) / span * (plot.right - plot.left);
    context.fillRect(x - 1.5, plot.top - 7, 3, 5);
  });
}

function renderEngineThroughput(points) {
  // Prefill runs one to two orders of magnitude above decode, so the two series get their
  // own axes inside this card instead of sharing one scale and flattening decode to a floor.
  const decodeValues = points.map((point) => point.avg_decode).filter(Number.isFinite);
  const prefillValues = points.map((point) => point.prefill).filter(Number.isFinite);
  const decodeAxis = engineAxis(decodeValues);
  const prefillAxis = engineAxis(prefillValues);
  drawChart("engine-decode-avg-chart", points, engineDecodeSeries, {
    maximum: decodeAxis.maximum,
    formatValue: (value) => `${value.toFixed(1)}`,
  });
  markOffScale("engine-decode-avg-chart", points, "avg_decode", decodeAxis.maximum);
  drawChart("engine-prefill-avg-chart", points, enginePrefillSeries, {
    maximum: prefillAxis.maximum,
    formatValue: (value) => `${Math.round(value)}`,
  });
  markOffScale("engine-prefill-avg-chart", points, "prefill", prefillAxis.maximum);
  legend("engine-decode-avg-legend", annotateSeries(engineDecodeSeries, points));
  legend("engine-prefill-avg-legend", annotateSeries(enginePrefillSeries, points));
  const decode = plottedWindow(points, "avg_decode");
  const prefill = plottedWindow(points, "prefill");
  const caps = [decodeAxis, prefillAxis].filter((axis) => axis.capped).length;
  const note = $("engine-throughput-note");
  if (note) {
    if (!points.length) {
      note.textContent = "No engine samples yet. This card plots only rates the engine reports; nothing is backfilled.";
    } else if (!decode.samples && !prefill.samples) {
      note.textContent = `${points.length} engine samples in the window carry no engine rate at all — the engine is parked or idle. The card stays empty instead of drawing zeros.`;
    } else {
      note.textContent = `Plotted ${points.length} engine sample${points.length === 1 ? "" : "s"} since the page last reloaded · ${decode.samples} with a decoding slot, ${prefill.samples} with a prompt read · gaps are slots that were parked, idle or prefilling, not zero.`
        + (caps ? ` · ${caps} axis${caps === 1 ? "" : "es"} capped at the 99th percentile because a few burst samples would flatten the series; those samples are marked as ticks above the axis.` : "");
    }
  }
}

async function refreshGpuLive() {
  const started = performance.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch("api/hermes-health", {cache: "no-store", signal: controller.signal, headers: {Accept: "application/vnd.clara.gpu+json"}});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    renderGpuLive(await response.json());
  } catch (error) {
    renderGpuLive({status: "unavailable", error: error.name === "AbortError" ? "Telemetry request timed out" : error.message});
  } finally {
    clearTimeout(timeout);
    // Schedule only after completion: a slow tunnel cannot pile up requests.
    setTimeout(refreshGpuLive, Math.max(250, GPU_REFRESH_MS - (performance.now() - started)));
  }
}

async function refreshHistory() {
  try {
    const response = await fetch(`history.json?t=${Date.now()}`, {cache: "no-store"});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    historyPayload = await response.json();
    renderHistory();
  } catch (error) {
    $("history-note").textContent = `History unavailable: ${error.message}`;
  }
}

function setupPasswordControls() {
  const controls = $("nas-password-controls");
  const httpsHint = $("nas-password-https");
  const status = $("nas-password-control-status");
  if (!controls || !httpsHint || !status) return;
  if (location.protocol !== "https:" || location.hostname !== "clara.local") return;
  controls.hidden = false;
  httpsHint.hidden = true;
  controls.querySelectorAll("[data-password-account]").forEach((button) => {
    button.addEventListener("click", async () => {
      const account = button.dataset.passwordAccount;
      if (!["clara-drive", "clara-backup"].includes(account)) return;
      const confirmed = window.confirm(`This immediately replaces the current login password for ${account}. The old login password stops working, but separately issued app passwords and existing sessions are not revoked. A new random password will download once. Continue?`);
      if (!confirmed) return;
      button.disabled = true;
      status.textContent = `Rotating ${account} login password…`;
      try {
        const response = await fetch("api/nas/password-rotate", {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: {"Content-Type": "application/json", "X-Clara-Action": "rotate-password"},
          body: JSON.stringify({account}),
        });
        if (!response.ok) {
          let message = `HTTP ${response.status}`;
          try { message = (await response.json()).error || message; } catch (_) {}
          throw new Error(message);
        }
        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = objectUrl;
        link.download = `${account}-temporary-password.txt`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        status.textContent = `The ${account} login password was rotated and downloaded once. Store it securely; it is not saved on the dashboard.`;
      } catch (error) {
        status.textContent = `Password rotation failed: ${error.message}. No password was downloaded.`;
      } finally {
        button.disabled = false;
      }
    });
  });
}

setupPasswordControls();

document.querySelectorAll("[data-range]").forEach((button) => button.addEventListener("click", () => {
  selectedHours = Number(button.dataset.range);
  document.querySelectorAll("[data-range]").forEach((item) => item.classList.toggle("active", item === button));
  renderHistory();
}));
document.addEventListener("click", (event) => {
  const item = event.target.closest("[data-diagnostic-id]");
  if (item) openDiagnostic(item.dataset.diagnosticId);
});
document.addEventListener("keydown", (event) => {
  const item = event.target.closest?.("[data-diagnostic-id]");
  if (item && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
    openDiagnostic(item.dataset.diagnosticId);
  }
});
$("health-detail-close").addEventListener("click", () => $("health-detail").close());
$("health-detail").addEventListener("click", (event) => {
  if (event.target === $("health-detail")) $("health-detail").close();
});
let resizeTimer;
window.addEventListener("resize", () => { window.clearTimeout(resizeTimer); resizeTimer = window.setTimeout(() => { renderHistory(); renderUsageHistory(); renderEngineThroughput(lastSlotWindow.points); drawHourlyCharts(); }, 120); });

refreshGpuLive();
refresh();
refreshHermes();
refreshHistory();
// Draw the empty usage chart once so its axes and legend exist before the first sample lands.
renderUsageHistory();
renderEngineThroughput([]);
// kanban t_0c4cd846: hourly engine-throughput card — empty draw plus its window selector and
// bar-click inspection, wired before the first GPU sample arrives.
renderHourlyHistory({});
$("engine-hourly-windows")?.querySelectorAll("button").forEach((button) => button.addEventListener("click", () => {
  hourlyWindowHours = Number(button.dataset.hours) || 0;
  $("engine-hourly-windows").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === button));
  drawHourlyCharts();
}));
["engine-hourly-decode-chart", "engine-hourly-prefill-chart"].forEach((canvasId) => $(canvasId)?.addEventListener("click", (event) => {
  const canvas = $(canvasId);
  const filled = fillHourlyRange(lastHourlyBuckets);
  if (!filled.length) { $("engine-hourly-note").textContent = "No buckets yet."; return; }
  const width = Math.max(300, canvas.clientWidth);
  const plot = {left: 48, right: width - 14};
  const group = (plot.right - plot.left) / filled.length;
  const x = event.clientX - canvas.getBoundingClientRect().left;
  const index = Math.max(0, Math.min(filled.length - 1, Math.floor((x - plot.left) / group)));
  const bucket = filled[index];
  $("engine-hourly-note").textContent = bucket.empty
    ? `${bucket.hour.replace("T", " ")} — no bucket (idle hour, or the accumulator had no sample then)`
    : `${bucket.hour.replace("T", " ")} · decode ${bucket.decode_tok_s ?? "—"} tok/s · prefill ${bucket.prefill_tok_s ?? "—"} tok/s · served ${bucket.served_tok_s ?? "—"} tok/s · tokens out ${humanTokens(bucket.output)} / in ${humanTokens(bucket.prompt)} / reused ${humanTokens(bucket.reused)} · ${bucket.requests} requests`;
}));
setInterval(refresh, 60000);
setInterval(refreshHermes, 2000);
setInterval(refreshHistory, 60000);

$("drive-search")?.addEventListener("input", (event) => { driveQuery = event.target.value; driveLimit = 100; refresh(); });
$("drive-more")?.addEventListener("click", () => { driveLimit += 100; refresh(); });
