/* Two-line solo drill workspace and picker.
 *
 * The drill is a room-shaped record (kind === "drill") served by the same
 * /api/rooms endpoints as the main rehearsal.  This controller mirrors the
 * main desk's candidate/recording/review flow but only renders the two chosen
 * targets; the entry snapshot is shown as fixed 前情 with parent-room audio.
 */

const byId = id => document.getElementById(id);
const labels = {
  active: "进行中", paused: "已暂停", finished: "两句已练完", archived: "已封存",
};

export function setupDrill(deps) {
  const { request, getScript, getMainRoom, refreshMain, goHome } = deps;
  const cuePlayer = new Audio();
  const picker = byId("drill-picker");
  const form = byId("drill-picker-form");
  const slotA = byId("drill-pick-a");
  const slotB = byId("drill-pick-b");
  const pickerInfo = byId("drill-picker-info");

  let drill = null;
  let recording = null;
  let draft = null;
  let pending = null;
  let busy = false;

  function show(message) {
    byId("drill-status").textContent = message;
  }

  function makeButton(labelText, run) {
    const element = document.createElement("button");
    element.type = "button";
    element.textContent = labelText;
    element.addEventListener("click", run);
    return element;
  }

  function guarded(run) {
    return async event => {
      event?.preventDefault();
      if (busy) return;
      busy = true;
      try {
        await run();
      } catch (error) {
        if (error.status === 409 && drill && !picker.open) {
          try {
            drill = await request(drillPath());
            await render();
          } catch (refreshError) {
            show(refreshError.message);
            return;
          }
        }
        show(error.message);
      } finally {
        busy = false;
      }
    };
  }

  function drillPath(id = drill.id) {
    return "/api/rooms/" + id;
  }

  function sceneOf(view) {
    return getScript().scenes.find(scene => scene.id === view.scene);
  }

  function lineOf(scene, id) {
    return scene.lines.find(line => line.id === id);
  }

  function silence() {
    cuePlayer.pause();
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  }

  function cueVoice(text) {
    if (!("speechSynthesis" in window)) return;
    const voice = window.speechSynthesis.getVoices().find(
      item => item.localService && /^zh/i.test(item.lang));
    if (!voice) return;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    window.speechSynthesis.speak(utterance);
  }

  async function mutate(action, data = {}) {
    const result = await request(drillPath() + "/" + action, {
      ...data, revision: drill.revision,
    });
    drill = result.room;
    return result.event;
  }

  function discardDraft() {
    draft = null;
    if (recording) {
      const previous = recording;
      recording = null;
      if (previous.state !== "inactive") previous.stop();
    }
    byId("drill-record").textContent = "录制选读";
    byId("drill-recording-status").textContent = "";
  }

  async function savePending() {
    if (!pending) return;
    await request(drillPath(pending.roomId) + "/audio/" + pending.eventId, pending.blob);
    pending = null;
    byId("drill-recording-status").textContent = "录音已保存。";
  }

  function renderContext() {
    const list = byId("drill-context");
    list.replaceChildren();
    if (!drill.context.length) {
      list.textContent = "进入独练时，主场这一遍还没有已发生的接话。";
      return;
    }
    drill.context.forEach((entry, index) => {
      const row = document.createElement("li");
      row.className = "drill-context-item";
      const head = document.createElement("div");
      head.className = "drill-context-head";
      head.textContent = (index + 1) + ". " + entry.role + " · " + entry.text +
        (entry.kind === "partner" ? "（对手句）" : "（我的接话）");
      const detail = document.createElement("small");
      detail.textContent = entry.kind === "partner"
        ? "进入时所用提示：" + (entry.hint || entry.text)
        : "当时选读：" + (entry.reading ?? "—") +
          (entry.matched ? " · 匹配：" + entry.matched.matched : "");
      row.append(head, detail);
      if (entry.audio) {
        const player = document.createElement("audio");
        player.controls = true;
        player.preload = "none";
        player.src = "/api/rooms/" + drill.parent + "/audio/" + entry.id;
        player.setAttribute("aria-label", "前情 " + entry.line_id + " 的回听音频");
        row.append(player);
        if (entry.kind === "partner") {
          row.append(makeButton("用本机语音读这句前情", () => {
            silence();
            cueVoice(entry.hint || entry.text);
          }));
        }
      }
      list.append(row);
    });
  }

  function renderSlots(scene) {
    const host = byId("drill-slots");
    host.replaceChildren();
    for (const status of drill.target_status) {
      const line = lineOf(scene, status.id);
      const card = document.createElement("div");
      card.className = "drill-slot drill-state-" + status.state;
      const title = document.createElement("div");
      title.className = "drill-slot-title";
      const name = document.createElement("strong");
      name.textContent = line.text;
      const code = document.createElement("span");
      code.className = "drill-slot-id";
      code.textContent = status.id + " · " + drill.role;
      const badge = document.createElement("span");
      badge.className = "drill-badge drill-badge-" + status.state;
      badge.textContent = {ready: "本遍可接", done: "本遍已练", locked: "缺前置，不可接"}[status.state];
      title.append(name, code, badge);
      card.append(title);
      if (status.state === "locked") {
        const why = document.createElement("p");
        why.className = "drill-slot-locked";
        const missingLabel = status.missing.map((id, index) =>
          (status.missing_text[index] ?? id) + "（" + id + "）").join("、");
        why.textContent = "进入时的前情缺：" + missingLabel +
          "；独练不补演主场后续句，这句仍不能接。";
        card.append(why);
      }
      if (status.state === "ready") {
        card.append(makeButton("选读这句 “" + line.text + "”", () => {
          byId("drill-reading").value = line.text;
          byId("drill-matches").replaceChildren();
        }));
      }
      host.append(card);
    }
  }

  function renderReview(takes) {
    const review = byId("drill-review");
    const open = new Set(Array.from(review.querySelectorAll("details[open]"), item => item.dataset.take));
    review.replaceChildren();
    for (const take of [...takes].reverse()) {
      const panel = document.createElement("details");
      panel.dataset.take = take.number;
      panel.open = take.number === drill.take || open.has(String(take.number));
      const title = document.createElement("summary");
      title.textContent = "第 " + take.number + " 遍 · " + (labels[take.status] ?? take.status) +
        " · " + take.entries.length + " 句";
      const list = document.createElement("ol");
      for (const entry of take.entries) {
        const row = document.createElement("li");
        const time = (entry.at_ms / 1000).toFixed(1);
        row.textContent = time + " 秒 · " + entry.role + " · " + entry.line_id + " · " + entry.text;
        const detail = document.createElement("small");
        detail.textContent = "选读：" + entry.reading + " · 匹配：" + entry.matched.matched;
        row.append(detail);
        if (entry.audio === "recording") {
          const player = document.createElement("audio");
          player.controls = true;
          player.preload = "none";
          player.src = drillPath() + "/audio/" + entry.id;
          player.setAttribute("aria-label", "第 " + take.number + " 遍 " + entry.line_id + " 的录音");
          row.append(player);
        }
        list.append(row);
      }
      panel.append(title, list);
      review.append(panel);
    }
  }

  async function refreshReview() {
    renderReview(await request(drillPath() + "/review"));
  }

  async function render() {
    const scene = sceneOf(drill);
    byId("drill-title").textContent = scene.title + " · 两处回话独练 · 第 " + drill.take +
      " 遍 · " + (labels[drill.status] ?? drill.status);
    byId("drill-pause").textContent = drill.status === "paused" ? "继续" : "暂停";
    byId("drill-pause").disabled = !["active", "paused"].includes(drill.status);
    byId("drill-suggest").disabled = drill.status !== "active";
    byId("drill-record").disabled = drill.status !== "active" && !recording;
    byId("drill-pending-audio").hidden = !pending;
    byId("drill-matches").replaceChildren();
    renderContext();
    renderSlots(scene);
    const samples = byId("drill-samples");
    samples.replaceChildren(...drill.available.map(line => makeButton("选读 " + line.text + " · " + line.id, () => {
      byId("drill-reading").value = line.text;
      byId("drill-matches").replaceChildren();
    })));
    if (!drill.available.length) {
      samples.textContent = "本遍两处回话当前都不可接或已练完，可点“再练一遍”。";
    }
    await refreshReview();
  }

  async function open(view) {
    drill = view;
    silence();
    discardDraft();
    pending = null;
    byId("drill-reading").value = "";
    byId("drill-status").textContent = "";
    byId("desk").hidden = true;
    byId("drill-desk").hidden = false;
    await render();
  }

  async function openById(id) {
    const view = await request("/api/rooms/" + id);
    if (view.kind !== "drill") throw new Error("这个编号不是独练。");
    await open(view);
  }

  function pickerLines(main) {
    const scene = getScript().scenes.find(item => item.id === main.scene);
    return {scene, lines: scene.lines.filter(line => line.role === main.role)};
  }

  function optionLabel(line, main) {
    const missing = line.after.filter(required => !main.completed.includes(required));
    const suffix = missing.length ? " · 缺前置" : " · 前置已齐";
    return line.text + "（" + line.id + "）" + suffix;
  }

  function updatePickerInfo(main, scene) {
    const chosen = [slotA.value, slotB.value];
    if (!chosen[0] || !chosen[1]) {
      pickerInfo.textContent = "请选择两处回话。";
      byId("drill-picker-go").disabled = true;
      return;
    }
    if (chosen[0] === chosen[1]) {
      pickerInfo.textContent = "两处要选不同的台词。";
      byId("drill-picker-go").disabled = true;
      return;
    }
    byId("drill-picker-go").disabled = false;
    const describe = (slot, id) => {
      const line = lineOf(scene, id);
      const missing = line.after.filter(required => !main.completed.includes(required));
      if (!missing.length) return slot + " " + line.text + "：前置已齐，进入后即可接。";
      return slot + " " + line.text + "：仍缺前置 " +
        missing.map(required => lineOf(scene, required)?.text ?? required).join("、") +
        "，进入独练后这句不可接。";
    };
    pickerInfo.textContent = describe("第一处", chosen[0]) + " ／ " + describe("第二处", chosen[1]);
  }

  function openPicker() {
    const main = getMainRoom();
    if (!main || main.kind === "drill") return;
    const {scene, lines} = pickerLines(main);
    slotA.replaceChildren(...lines.map(line => new Option(optionLabel(line, main), line.id)));
    slotB.replaceChildren(...lines.map(line => new Option(optionLabel(line, main), line.id)));
    const responses = lines.filter(line => line.after.length);
    const preferred = (responses.length >= 2 ? responses : lines).slice(0, 2);
    slotA.value = preferred[0]?.id ?? "";
    slotB.value = preferred[1]?.id ?? preferred[0]?.id ?? "";
    byId("drill-picker-context").textContent =
      "将沿用「" + scene.title + "」主场当前这一遍已发生的 " + main.completed.length +
      " 句接话作为前情；独练每一遍都从这份前情开始，练习与录音都单独保存，不改动主场进度。";
    updatePickerInfo(main, scene);
    picker.showModal();
  }

  async function refreshHistory() {
    const main = getMainRoom();
    const host = byId("drill-list");
    if (!main || main.kind === "drill") return;
    let data;
    try {
      data = await request("/api/rooms/" + main.id + "/drills");
    } catch {
      return;
    }
    const script = getScript();
    host.replaceChildren();
    if (!data.drills.length) {
      host.textContent = "还没有独练记录。练到中段时可点上方“选两处独练”。";
      return;
    }
    for (const item of [...data.drills].reverse()) {
      const scene = script.scenes.find(scene => scene.id === item.scene);
      const names = item.targets.map(id => {
        const line = lineOf(scene, id);
        return line ? line.text + "（" + id + "）" : id;
      }).join(" ＋ ");
      const row = document.createElement("div");
      row.className = "drill-history-item";
      const text = document.createElement("small");
      text.textContent = names + " · 共 " + item.runs + " 遍 · " + (labels[item.status] ?? item.status);
      const openButton = makeButton("打开独练", guarded(async () => {
        await openById(item.id);
        location.hash = "drill/" + item.id;
      }));
      row.append(text, openButton);
      host.append(row);
    }
  }

  byId("open-drill").addEventListener("click", () => {
    try {
      openPicker();
    } catch (error) {
      show(error.message);
    }
  });
  byId("drill-picker-cancel").addEventListener("click", () => picker.close());
  slotA.addEventListener("change", () => updatePickerInfo(getMainRoom(),
    sceneOf(getMainRoom())));
  slotB.addEventListener("change", () => updatePickerInfo(getMainRoom(),
    sceneOf(getMainRoom())));

  form.addEventListener("submit", guarded(async () => {
    const main = getMainRoom();
    const targets = [slotA.value, slotB.value];
    if (targets[0] === targets[1]) throw new Error("请选择两处不同的回话。");
    const view = await request("/api/rooms/" + main.id + "/drills", {
      revision: main.revision, targets,
    });
    picker.close();
    await open(view);
    location.hash = "drill/" + view.id;
    show("已进入两处独练；每一遍都沿用进入时的前情，主场进度未改动。");
  }));

  byId("drill-exit").addEventListener("click", guarded(async () => {
    silence();
    discardDraft();
    pending = null;
    await goHome();
  }));

  byId("drill-pause").addEventListener("click", guarded(async () => {
    await mutate(drill.status === "paused" ? "resume" : "pause");
    if (drill.status === "paused") silence();
    await render();
    show(labels[drill.status]);
  }));

  byId("drill-next").addEventListener("click", guarded(async () => {
    await mutate("restart");
    silence();
    discardDraft();
    pending = null;
    byId("drill-reading").value = "";
    await render();
    show("已开始新一遍；上一遍的事件与录音仍在下方分别回听。");
  }));

  byId("drill-reading").addEventListener("input", () =>
    byId("drill-matches").replaceChildren());

  byId("drill-suggest").addEventListener("click", guarded(async () => {
    const reading = byId("drill-reading").value;
    const matches = await request(drillPath() + "/suggest", {
      revision: drill.revision, reading,
    });
    if (reading !== byId("drill-reading").value) return;
    const scene = sceneOf(drill);
    byId("drill-matches").replaceChildren(...matches.map(match => {
      const line = lineOf(scene, match.line_id);
      const after = line.after.length ? " · 接在 " + line.after.join("、") + " 后" : "";
      const title = "确认 " + line.text + " · " + line.id + after +
        " · " + Math.round(match.score * 100) + "%";
      return makeButton(title, guarded(async () => {
        if (recording) throw new Error("请先结束当前录音。");
        if (pending && draft) throw new Error("请先重试保存上一句录音。");
        const event = await mutate("confirm", {line_id: line.id, reading});
        if (draft) {
          pending = {roomId: drill.id, eventId: event.id, blob: draft};
          byId("drill-pending-audio").hidden = false;
        }
        discardDraft();
        byId("drill-reading").value = "";
        await render();
        if (pending?.eventId === event.id) {
          await savePending();
          await refreshReview();
        }
        show("已确认 " + line.id + "。");
      }));
    }));
    show(matches.length ? "请按接话位置确认候选；缺前置的回话不会出现。"
      : "当前没有匹配的可接回话。");
  }));

  byId("drill-save-audio").addEventListener("click", guarded(async () => {
    await savePending();
    await refreshReview();
  }));

  byId("drill-record").addEventListener("click", guarded(async () => {
    if (recording) {
      if (recording.state === "recording") recording.stop();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      throw new Error("当前浏览器无法录音，可继续使用选读片段排练。");
    }
    const stream = await navigator.mediaDevices.getUserMedia({audio: true});
    let recorder;
    try {
      recorder = new MediaRecorder(stream);
      const chunks = [];
      recorder.addEventListener("dataavailable", event => chunks.push(event.data));
      recorder.addEventListener("stop", () => {
        stream.getTracks().forEach(track => track.stop());
        if (recording !== recorder) return;
        recording = null;
        const blob = new Blob(chunks, {type: recorder.mimeType.split(";")[0]});
        draft = blob.size > 0 && blob.size <= 2_000_000 ? blob : null;
        byId("drill-record").textContent = "录制选读";
        byId("drill-record").disabled = drill.status !== "active";
        byId("drill-recording-status").textContent =
          draft ? "录音待随下一句确认保存。" : "录音为空或超过 2 MB。";
      });
      recorder.start();
    } catch (error) {
      stream.getTracks().forEach(track => track.stop());
      throw error;
    }
    draft = null;
    recording = recorder;
    byId("drill-record").textContent = "结束录制";
    byId("drill-recording-status").textContent = "正在录制。";
  }));

  return {openById, refreshHistory};
}
