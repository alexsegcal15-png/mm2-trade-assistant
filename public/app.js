let currentUser = null;
let allWeapons = [];      // caché de /api/values
let pickerTarget = null;  // qué slot/inventario se está rellenando ahora mismo

// -------------------- Arranque --------------------
async function init() {
  currentUser = await fetch("/api/auth/me").then(r => r.json());
  renderAuthBox();
  updateLockedTabs();

  allWeapons = await fetch("/api/values").then(r => r.json());

  renderTradeSlots("offerYours");
  renderTradeSlots("offerTheirs");
  renderTradeSlots("offerYoursInv");
  renderTradeSlots("offerTheirsInv");

  if (currentUser) await loadInventory();

  document.querySelectorAll("#tabs button").forEach(btn => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });
}

function renderAuthBox() {
  const box = document.getElementById("authBox");
  if (currentUser) {
    box.innerHTML = `
      <img src="${currentUser.avatar || ""}" width="28" style="border-radius:50%;vertical-align:middle">
      ${currentUser.username}
      <a href="/api/auth/logout">Cerrar sesión</a>`;
  } else {
    box.innerHTML = `<a href="/api/auth/login"><button>Iniciar sesión con Roblox</button></a>`;
  }
}

function updateLockedTabs() {
  document.querySelectorAll("#tabs button[data-locked='true']").forEach(btn => {
    btn.disabled = !currentUser;
  });
}

function switchTab(tab) {
  const btn = document.querySelector(`#tabs button[data-tab="${tab}"]`);
  if (btn.disabled) { alert("Inicia sesión con Roblox para usar esta sección."); return; }
  document.querySelectorAll("#tabs button").forEach(b => b.classList.remove("active"));
  document.querySelectorAll(".tab-panel").forEach(p => p.classList.remove("active"));
  btn.classList.add("active");
  document.getElementById(`tab-${tab}`).classList.add("active");
}

// -------------------- Sección TRADE (y Trade+Inv) --------------------
// slots guardados en memoria: { offerYours: [weapon,null,null,null], ... }
const offers = { offerYours: [null,null,null,null], offerTheirs: [null,null,null,null],
                  offerYoursInv: [null,null,null,null], offerTheirsInv: [null,null,null,null] };

function renderTradeSlots(offerId) {
  const container = document.querySelector(`#${offerId} .slots`);
  container.innerHTML = "";
  offers[offerId].forEach((weapon, i) => {
    const div = document.createElement("div");
    div.className = "slot";
    div.innerHTML = weapon
      ? `<img src="${weapon.image_url || ""}" title="${weapon.name} (${weapon.value})">`
      : "+";
    div.onclick = () => openPicker(offerId, i);
    container.appendChild(div);
  });
  recalculate(offerId);
}

function recalculate(offerIdChanged) {
  const isInv = offerIdChanged.includes("Inv");
  const yoursId = isInv ? "offerYoursInv" : "offerYours";
  const theirsId = isInv ? "offerTheirsInv" : "offerTheirs";
  const resultBox = document.getElementById(isInv ? "tradeInvResult" : "tradeResult");

  const yoursTotal = offers[yoursId].filter(Boolean).reduce((s, w) => s + w.value, 0);
  const theirsTotal = offers[theirsId].filter(Boolean).reduce((s, w) => s + w.value, 0);
  const diff = yoursTotal - theirsTotal;

  let text;
  if (diff === 0) text = `Empate exacto (${yoursTotal} = ${theirsTotal})`;
  else if (diff > 0) text = `Ganas ${diff} (tu oferta vale ${yoursTotal} vs ${theirsTotal})`;
  else text = `Pierdes ${Math.abs(diff)} (tu oferta vale ${yoursTotal} vs ${theirsTotal})`;
  resultBox.textContent = text;
}

// -------------------- Selector modal de armas --------------------
function openPicker(offerId, slotIndex) {
  pickerTarget = { offerId, slotIndex };
  document.getElementById("pickerModal").classList.remove("hidden");
  renderPickerGrid(allWeapons);
}
function renderPickerGrid(list) {
  const grid = document.getElementById("pickerGrid");
  grid.innerHTML = "";
  list.forEach(w => {
    const el = document.createElement("div");
    el.className = "inv-item";
    el.innerHTML = `<img src="${w.image_url || ""}" width="50"><div>${w.name}</div><div>${w.value}</div>`;
    el.onclick = () => {
      offers[pickerTarget.offerId][pickerTarget.slotIndex] = w;
      renderTradeSlots(pickerTarget.offerId);
      document.getElementById("pickerModal").classList.add("hidden");
    };
    grid.appendChild(el);
  });
}
document.getElementById("pickerSearch").addEventListener("input", (e) => {
  const q = e.target.value.toLowerCase();
  renderPickerGrid(allWeapons.filter(w => w.name.toLowerCase().includes(q)));
});
document.getElementById("pickerClose").onclick = () => document.getElementById("pickerModal").classList.add("hidden");

// -------------------- Sección IA --------------------
document.getElementById("iaAnalyze").onclick = async () => {
  const file = document.getElementById("iaFile").files[0];
  if (!file) return alert("Sube una imagen del trade primero.");
  const fd = new FormData();
  fd.append("image", file);
  const res = await fetch("/api/ai/analyze-trade-photo", { method: "POST", body: fd });
  const data = await res.json();
  const box = document.getElementById("iaResult");
  if (data.error) { box.textContent = data.error; return; }

  const fmt = (offer) => offer.map(i => `${i.name}: ${i.value ?? "no encontrado"}`).join(", ");
  box.innerHTML = `
    <p><b>Tu oferta:</b> ${fmt(data.yourOffer)} (total ${data.yourTotal})</p>
    <p><b>Su oferta:</b> ${fmt(data.theirOffer)} (total ${data.theirTotal})</p>
    <p><b>Resultado:</b> ${data.result} por ${data.difference}</p>
    <p><small>Revisa que la IA haya identificado bien cada arma antes de confiar en el resultado.</small></p>`;
};

// -------------------- Sección Inventario --------------------
async function loadInventory() {
  const data = await fetch("/api/inventory").then(r => r.json());
  const grid = document.getElementById("invGrid");
  grid.innerHTML = "";
  data.items.forEach(it => {
    const el = document.createElement("div");
    el.className = "inv-item";
    el.innerHTML = `<img src="${it.image_url || ""}" width="50">
      <div>${it.weapon_name} x${it.quantity}</div>
      <div>${(it.value || 0) * it.quantity}</div>`;
    grid.appendChild(el);
  });
  document.getElementById("invTotal").textContent = `Valor total del inventario: ${data.total}`;

  // también rellena el mini-inventario de la pestaña Trade+Inv
  const mini = document.getElementById("miniInventory");
  mini.innerHTML = "";
  data.items.forEach(it => {
    const el = document.createElement("div");
    el.className = "inv-item";
    el.innerHTML = `<img src="${it.image_url || ""}" width="30"><div>${it.weapon_name}</div>`;
    el.onclick = () => {
      const slotIndex = offers.offerYoursInv.findIndex(s => !s);
      if (slotIndex === -1) return alert("Ya tienes 4 objetos en tu oferta.");
      offers.offerYoursInv[slotIndex] = { name: it.weapon_name, image_url: it.image_url, value: it.value || 0 };
      renderTradeSlots("offerYoursInv");
    };
    mini.appendChild(el);
  });
}

document.getElementById("invAddBtn").onclick = () => {
  pickerTarget = { inventoryMode: true };
  document.getElementById("pickerModal").classList.remove("hidden");
  renderPickerGrid(allWeapons);
};
// Sobrescribimos el click del picker para que, en modo inventario, llame a la API
const originalRenderPickerGrid = renderPickerGrid;
renderPickerGrid = function (list) {
  const grid = document.getElementById("pickerGrid");
  grid.innerHTML = "";
  list.forEach(w => {
    const el = document.createElement("div");
    el.className = "inv-item";
    el.innerHTML = `<img src="${w.image_url || ""}" width="50"><div>${w.name}</div><div>${w.value}</div>`;
    el.onclick = async () => {
      if (pickerTarget.inventoryMode) {
        await fetch("/api/inventory", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ weapon_name: w.name, quantity: 1 }),
        });
        await loadInventory();
      } else {
        offers[pickerTarget.offerId][pickerTarget.slotIndex] = w;
        renderTradeSlots(pickerTarget.offerId);
      }
      document.getElementById("pickerModal").classList.add("hidden");
    };
    grid.appendChild(el);
  });
};

document.getElementById("invAutoBtn").onclick = () => document.getElementById("invAutoFile").click();
document.getElementById("invAutoFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append("image", file);
  const res = await fetch("/api/inventory/auto-detect", { method: "POST", body: fd });
  const data = await res.json();
  if (data.error) return alert(data.error);
  await loadInventory();
  alert(`Se añadieron ${data.added.length} objetos. Revisa el inventario para corregir lo que la IA no haya acertado.`);
});

init();