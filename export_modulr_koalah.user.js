// ==UserScript==
// @name         LTOA - Export Modulr vers Koalah
// @namespace    https://ltoa-assurances.fr/
// @version      0.4.14
// @description  Export d'une fiche client Modulr vers Koalah avec contrôle Individuel/Famille.
// @match        https://courtage.modulr.fr/*
// @match        https://plateforme.ltoa-assurances.fr/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @updateURL    https://raw.githubusercontent.com/BiggerThanTheMall/export_modulr_koalah/main/export_modulr_koalah.user.js
// @downloadURL  https://raw.githubusercontent.com/BiggerThanTheMall/export_modulr_koalah/main/export_modulr_koalah.user.js
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";
  const STORE = "ltoa_modulr_koalah_pending_v2";
  const TOKEN_PREFIX="ltoa_koalah_import_";
  const MAX_IMPORT_AGE=10*60*1000;
  const KOALAH_NEW = "https://plateforme.ltoa-assurances.fr/clients/nouveau";
  const AUTO_SUBMIT = false;
  const clean = (v) => (v || "").replace(/\s+/g, " ").trim();
  const norm = (v) => clean(v).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

    // Work on a clone, including when the page was parsed with DOMParser.
    function ltoaLines(node) {
        if (!node) return [];
        const copy = node.cloneNode(true);
        copy.querySelectorAll('script,style,textarea,input,button,select,[hidden],.hidden,.ui_copy_button,.contact_line_copy,.modulr-addr-btns,.modulr-age-badge,#export-btn-container,#export-btn,#export-dropdown').forEach(el => el.remove());
        copy.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
        copy.querySelectorAll('div,p,li').forEach(el => { el.prepend('\n'); el.append('\n'); });
        return copy.textContent.split(/\r?\n/).map(s => s.replace(/\s+/g,' ').trim()).filter(Boolean);
    }

    function ltoaAddress(node) {
        const lines = ltoaLines(node);
        if (/^france$/i.test(lines.at(-1) || '')) lines.pop();
        // Certaines adresses séparent la commune du code par un saut de ligne.
        if (/^\d{5}$/.test(lines.at(-2) || '') && /^[\p{L}][\p{L} .’'()-]*(?:\s+CEDEX\s*\d*)?$/iu.test(lines.at(-1) || '')) {
            lines.splice(-2,2,lines.slice(-2).join(' '));
        }
        const matches = lines.map(s => s.match(/^(\d{5})\s+(.+)$/u)).filter(Boolean);
        const postal = matches.length === 1 && matches[0][0] === lines.at(-1) &&
            /[\p{L}]/u.test(matches[0][2]) ? matches[0] : null;
        return {
            full: lines.join(', '), streets: postal ? lines.slice(0,-1) : [],
            cp: postal?.[1] || '', city: postal?.[2] || ''
        };
    }

    // Contact previews and related cards can repeat the primary card's IDs.
    function ltoaClientCard(doc) {
        const cards = [...doc.querySelectorAll('.vcard')].filter(n =>
            !n.closest('#clients_users_and_contacts,#related_clients,.client_association_sub_tab,span.hidden,.icons_cell'));
        const main = cards.filter(n => n.closest('.entity_info_block_0'));
        return (main.length ? main : cards).length === 1 ? (main[0] || cards[0]) : null;
    }

    function ltoaPrimaryAddress(doc) {
        const card = ltoaClientCard(doc);
        if (!card && doc.querySelector('.vcard')) return ltoaAddress(null);
        const scope = card || doc;
        const main = scope.querySelectorAll('[id="address_block_1"] .address_block_content');
        const nodes = main.length ? main : scope.querySelectorAll('.address_block_content');
        return ltoaAddress(nodes.length === 1 ? nodes[0] : null);
    }

  function valueByLabel(doc, wanted) {
    const target = norm(wanted);
    for (const block of doc.querySelectorAll(".car_template_field,.card_template_field")) {
      const ps = block.querySelectorAll("p");
      if (ps.length >= 2 && norm(ps[0].textContent).includes(target)) {
        const value = ltoaLines(ps[1]).join(" ");
        return norm(value).includes("non renseigne") ? "" : value;
      }
    }
    return "";
  }

  function normalizedBirthDate(value){
    const v=clean(value);
    const iso=v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    const fr=v.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
    if(!iso&&!fr)return "";
    const y=Number(iso?iso[1]:fr[3]),m=Number(iso?iso[2]:fr[2]),d=Number(iso?iso[3]:fr[1]);
    const today=new Date();
    const parsed=new Date(y,m-1,d);
    if(y<1900||parsed.getFullYear()!==y||parsed.getMonth()!==m-1||parsed.getDate()!==d||parsed>today)return "";
    return String(y).padStart(4,"0")+"-"+String(m).padStart(2,"0")+"-"+String(d).padStart(2,"0");
  }

  function readBirthDate(doc){
    // Read only the actual date-of-birth value, not an ancestor's full text
    // (which can contain a 2024/2026 contract or creation date).
    const blocks=[...doc.querySelectorAll(".car_template_field,.card_template_field")];
    for(const block of blocks){
      const ps=block.querySelectorAll("p");
      if(ps.length<2||norm(ps[0].textContent).replace(/\s*:\s*$/,"")!=="date de naissance")continue;
      const dateNode=ps[1].cloneNode(true);
      dateNode.querySelectorAll(".modulr-age-badge").forEach(badge=>badge.remove());
      const value=normalizedBirthDate(dateNode.textContent);
      if(value)return value;
    }
    for(const input of doc.querySelectorAll("input")){
      const key=norm([input.name,input.id,input.getAttribute("data-field"),input.getAttribute("data-name"),input.getAttribute("aria-label")].filter(Boolean).join(" "));
      if(!/(date.?de.?naissance|date_?naissance|datenaissance|birth.?date|dob)/.test(key))continue;
      const value=normalizedBirthDate(input.value||input.getAttribute("value")||"");
      if(value)return value;
    }
    for(const row of doc.querySelectorAll("tr,dl")){
      const label=row.querySelector("th,dt");
      const value=row.querySelector("td,dd");
      if(label&&value&&norm(label.textContent).replace(/\s*:\s*$/,"")==="date de naissance"){
        const parsed=normalizedBirthDate(value.textContent);
        if(parsed)return parsed;
      }
    }
    const body=doc.body?.innerText||doc.body?.textContent||"";
    const match=body.match(/(?:^|\n)\s*date\s+de\s+naissance\s*[:\-]?\s*(\d{1,2}[\/.-]\d{1,2}[\/.-]\d{4}|\d{4}-\d{2}-\d{2})(?=\s|$)/i);
    return match?normalizedBirthDate(match[1]):"";
  }

  function parsePerson(doc, explicitId = "") {
    const card = ltoaClientCard(doc);
    const cardName = clean(ltoaLines(card?.querySelector(".vcard_name")).join(" "));
    const pageTitle = clean(ltoaLines(doc.querySelector("h1.page_title")).join(" "));
    const id = explicitId || doc.querySelector("#client_id_")?.value || "";
    let civilite = "";
    if (/^Mme\b/i.test(cardName)) civilite = "Mme";
    else if (/^Mlle\b/i.test(cardName)) civilite = "Mlle";
    else if (/^M\.?\b/i.test(cardName)) civilite = "M";
    let nom = "", prenom = "";
    // Source prioritaire : la vCard Modulr, beaucoup plus propre que le h1 qui peut contenir
    // des libellés/boutons ajoutés par d'autres scripts.
    const identity = cardName.replace(/^(Mme|Mlle|M\.?)(\s+)/i, "");
    if (identity) {
      const upperTail = !identity.includes(",") && identity.match(/^(.*?)(\s+)([A-ZÀ-ÖØ-Ý][A-ZÀ-ÖØ-Ý' -]+)$/);
      if (upperTail) {
        prenom = clean(upperTail[1]);
        nom = clean(upperTail[3]);
      } else {
        const commaV = identity.lastIndexOf(",");
        if (commaV > -1) {
          nom = clean(identity.slice(0, commaV));
          prenom = clean(identity.slice(commaV + 1));
        } else {
          const bits = identity.split(/\s+/);
          prenom = bits.shift() || "";
          nom = bits.join(" ");
        }
      }
    }
    // Fallback uniquement si la vCard ne suffit pas.
    if ((!nom || !prenom) && pageTitle) {
      const comma = pageTitle.lastIndexOf(",");
      if (comma > -1) {
        const left = clean(pageTitle.slice(0, comma));
        const right = clean(pageTitle.slice(comma + 1));
        if (!nom) nom = left;
        if (!prenom) prenom = right;
      }
    }
    const address = ltoaPrimaryAddress(doc);
    const codePostal = address.cp, ville = address.city;
    const tel = clean(card?.querySelector('a[href^="tel:"]')?.textContent);
    const emailEl = [...(card?.querySelectorAll("a[title]") || [])].find(a => /@/.test(a.getAttribute("title") || ""));
    return {
      modulrId:id, civilite, nom, prenom,
      dateNaissance:readBirthDate(doc),
      lieuNaissance:valueByLabel(doc,"Ville de naissance"),
      paysNaissance:valueByLabel(doc,"Pays de naissance"),
      nationalite:valueByLabel(doc,"Nationalité"),
      situationFamiliale:valueByLabel(doc,"Situation matrimoniale"),
      regimeSocial:valueByLabel(doc,"Régime social") || valueByLabel(doc,"Statut professionnel") || valueByLabel(doc,"Profession"),
      adresse:address.streets.join(", "), codePostal, ville, telephone:tel,
      email:emailEl ? clean(emailEl.getAttribute("title")) : ""
    };
  }


  // Read only text currently present in ModulR. A blank is not evidence of "Non".
  function descriptions(doc){
    const nodes=[...doc.querySelectorAll('[class*="description"],[id*="description"],[class*="contract"],[class*="devis"],textarea')];
    return [...new Set(nodes.map(n=>clean(n.value||n.innerText||n.textContent)).filter(t=>t.length>5&&t.length<15000))].join("\n");
  }
  function inferFromDescription(text){
    const lines=String(text||"").split(/\n|[;|]/).map(clean);
    let pays="",couverture="";
    for(const line of lines){
      let m=line.match(/(?:pays\s*(?:de\s*)?(?:rapatriement|destination)|rapatriement\s*(?:vers|en|au)|destination)\s*[:\-]?\s*([A-Za-zÀ-ÿ' -]{3,45})/i);
      if(m&&!pays)pays=clean(m[1]);
      if(/(?:assur[ée]|couvert|assurance).{0,45}(?:12 derniers mois|douze derniers mois|12 mois)/i.test(line)){
        if(/\b(non|pas|aucun|jamais)\b/i.test(line))couverture="Non";
        else if(/\b(oui|deja|déjà|actuellement)\b/i.test(line))couverture="Oui";
      }
    }
    return {paysRapatriement:pays,assure12Mois:couverture};
  }
  function regimeFromModulr(value){
    const v=norm(value);
    if(/\b(tns|travailleur non salarie|independant|independants|rsi|ssi|msa|agricole|fonction publique|fonctionnaire|regime special)\b/.test(v))return clean(value);
    return "Sécurité sociale";
  }

  function familyLinks(doc) {
    const result = [], seen = new Set();
    for (const a of doc.querySelectorAll('a[href*="/clients/clients_card.php?id="]')) {
      const li = a.closest("li");
      if (!li) continue;
      const text = clean(li.textContent);
      let relation = "";
      if (/\(conjoint\)/i.test(text)) relation = "Conjoint";
      else if (/\(enfant\)/i.test(text)) relation = "Enfant";
      else continue;
      const url = new URL(a.getAttribute("href"), location.origin);
      const id = url.searchParams.get("id");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      result.push({id,relation,url:url.href.split("#")[0],label:clean(a.textContent)});
    }
    return result;
  }

  async function loadRelative(link) {
    try {
      const r = await fetch(link.url,{credentials:"include"});
      if (!r.ok) throw new Error("HTTP "+r.status);
      const html = await r.text();
      const doc = new DOMParser().parseFromString(html,"text/html");
      return {...parsePerson(doc,link.id),relation:link.relation};
    } catch(e) {
      return {modulrId:link.id,relation:link.relation,nom:link.label,prenom:"",_error:e.message};
    }
  }

  function injectStyle() {
    if (document.getElementById("ltoa-k-style")) return;
    const s=document.createElement("style");
    s.id="ltoa-k-style";
    s.textContent=".ltoa-k-missing{border:2px solid #dc2626!important;background:#fff1f2!important;box-shadow:0 0 0 3px #fecdd3!important;font-weight:600!important}.ltoa-k-label-missing{color:#b91c1c!important;font-weight:800!important}.ltoa-k-row-btn{display:inline-flex;align-items:center;gap:5px;border:1px solid #aebdc9;border-radius:5px;background:#f5f8fa;color:#215c7f;padding:4px 7px;cursor:pointer;font-weight:600;font-size:11px;white-space:nowrap}.ltoa-k-row-btn:hover{background:#e4eef5;border-color:#215c7f}.ltoa-k-row-btn img{width:19px;height:19px;object-fit:contain}.ltoa-modal-head{display:flex;align-items:center;gap:12px;margin-bottom:16px;padding-bottom:13px;border-bottom:1px solid #e1e8ee}.ltoa-modal-head img{width:45px;height:45px;object-fit:contain;padding:5px;border:1px solid #e1e8ee;border-radius:10px}.ltoa-modal-head h2{margin:0;font-size:19px;color:#193552}.ltoa-modal-head p{margin:4px 0 0;font-size:12px;color:#6b7785}#ltoa-k-overlay{position:fixed;inset:0;z-index:999999;background:#0008;display:flex;align-items:center;justify-content:center;font-family:Arial,sans-serif}#ltoa-k-modal{width:min(740px,94vw);max-height:88vh;overflow:auto;background:#fff;border-radius:14px;padding:20px;color:#1d2730;box-shadow:0 20px 70px #0006;font-size:13px}#ltoa-k-modal h3{font-size:13px;margin:15px 0 9px;color:#193552}.ltoa-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 18px;background:#f4f7f9;padding:14px;border-radius:8px}.ltoa-person{border:1px solid #d9e0e5;border-radius:8px;padding:10px;margin:8px 0}.ltoa-warn{color:#9b5b00;font-weight:700}.ltoa-ok{color:#19703d;font-weight:700}.ltoa-actions{display:flex;justify-content:flex-end;gap:10px;margin-top:18px}.ltoa-actions button{border:0;border-radius:7px;padding:10px 14px;cursor:pointer}.ltoa-primary{background:#215c7f;color:#fff;font-weight:700}.ltoa-extra{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:12px}.ltoa-extra label{display:flex;flex-direction:column;gap:6px;font-size:13px;font-weight:600}.ltoa-extra input,.ltoa-extra select{border:1px solid #cad5e2;padding:10px;border-radius:8px;background:white;color:#1d2730}.ltoa-extra .ltoa-missing{border:2px solid #dc5555;background:#fffafa}.ltoa-extra .ltoa-complete{border:2px solid #24945c;background:#f7fff9}.ltoa-extra small{font-size:11px;color:#5b6776}#ltoa-k-banner{position:fixed;right:16px;bottom:16px;top:auto;left:auto;width:min(315px,calc(100vw - 32px));z-index:999999;background:#fff;border:1px solid #bbcedc;border-left:4px solid #215c7f;border-radius:11px;padding:11px 13px;box-shadow:0 5px 22px #0002;font-family:Arial,sans-serif;font-size:12px;line-height:1.5;color:#334155;pointer-events:none}#ltoa-k-banner b{color:#193552}#ltoa-k-status{display:block;margin-top:4px;font-size:11px;color:#64748b}";
    if (location.hostname === "courtage.modulr.fr") s.textContent += `
      .ui_button.ltoa-k-row-btn{height:var(--button-height,33px);font:inherit;font-size:13px;font-weight:500;gap:6px;border:1px solid var(--mdr-color-border,#d2dae0);background:var(--mdr-color-surface,#fff);color:var(--mdr-color-text,#131f2e);border-radius:var(--mdr-radius-sm,6px);margin-inline-start:6px;padding:5px 9px}
      .ui_button.ltoa-k-row-btn img{width:16px;height:16px}
      .ui_button.ltoa-k-row-btn:is(:hover,:focus-visible){background:var(--mdr-color-surface-page,#f5f6f7);border-color:var(--mdr-color-primary,#688396)}
      #ltoa-k-overlay{font-family:inherit}
      #ltoa-k-modal{box-sizing:border-box;border-radius:var(--mdr-radius-lg,12px);background:var(--mdr-color-surface,#fff);color:var(--mdr-color-text,#131f2e);overscroll-behavior:contain}
      #ltoa-k-modal :is(input,select,button){border-radius:var(--mdr-radius-sm,6px);font-family:inherit}
      #ltoa-k-modal .ltoa-actions button{min-height:var(--button-height,33px);padding:5px 12px;font-weight:500}
      #ltoa-k-modal .ltoa-primary{background:var(--mdr-color-primary,#688396);color:var(--mdr-color-on-primary,#fff)}
      #ltoa-k-modal .ltoa-grid{background:var(--mdr-color-surface-page,#f5f6f7);border-radius:var(--mdr-radius-md,8px)}
      @media(max-width:600px){#ltoa-k-modal :is(.ltoa-grid,.ltoa-extra){grid-template-columns:1fr}#ltoa-k-modal .ltoa-actions{flex-wrap:wrap}}
    `;
    document.head.appendChild(s);
  }

  async function openReview(row) {
    if (!row?.isConnected || !estimateIsEligible(row) || document.querySelector('#ltoa-k-overlay')) return;
    const estimateId=row.getAttribute('data-entity_id');
    const page=location.href;
    const principal=parsePerson(document), links=familyLinks(document);
    // Do not infer a destination from another estimate or a contract on the same client.
    const detail = row.nextElementSibling;
    const scoped = detail?.matches('tr.element_toggle_by_previous:not([data-class_name])') ? detail : row;
    const bold = [...scoped.querySelectorAll('td span.bold')].map(n=>ltoaLines(n).join(' '));
    const fromDescription=inferFromDescription([descriptions(scoped),...bold].join('\n'));
    principal.paysRapatriement=fromDescription.paysRapatriement;
    principal.assure12Mois=fromDescription.assure12Mois;
    principal.regimeSocialKoalah=regimeFromModulr(principal.regimeSocial);
    const btn=row.querySelector(".ltoa-k-row-btn");
    if(btn){btn.disabled=true;btn.dataset.originalHtml=btn.innerHTML;btn.textContent="Chargement...";}
    const family=await Promise.all(links.map(loadRelative));
    if(btn){btn.disabled=false;btn.innerHTML=btn.dataset.originalHtml||"KOALAH";}

    const familyHtml = family.length ? family.map((p,i)=>{
      const missing=[];
      if(!p.civilite) missing.push("civilité");
      if(!p.nom) missing.push("nom");
      if(!p.prenom) missing.push("prénom");
      if(!p.dateNaissance) missing.push("date de naissance");
      return '<div class="ltoa-person"><label><input type="checkbox" class="ltoa-member" data-i="'+i+'" checked> <b>'+esc(p.relation)+'</b> — '+esc(p.civilite)+' '+esc(p.prenom)+' '+esc(p.nom)+'</label><div style="margin-left:24px;margin-top:5px">Naissance : '+esc(p.dateNaissance||"Non renseignée")+(missing.length?' <span class="ltoa-warn">· Manque : '+esc(missing.join(", "))+'</span>':' <span class="ltoa-ok">· OK</span>')+'</div></div>';
    }).join("") : "<p>Aucun conjoint/enfant explicite détecté dans les associations Modulr.</p>";

    if (location.href!==page || row.getAttribute('data-entity_id')!==estimateId || !row.isConnected ||
        !estimateIsEligible(row) || document.querySelector('#ltoa-k-overlay')) return;
    const overlay=document.createElement("div");
    overlay.id="ltoa-k-overlay";
    overlay.innerHTML='<div id="ltoa-k-modal"><div class="ltoa-modal-head"><img alt="" src="https://plateforme.ltoa-assurances.fr/brand/koalah/koalah-mark.png"><div><h2>Export vers KOALAH · Devis n° '+esc(estimateId)+'</h2><p>Contrôlez les données avant leur transfert</p></div></div><h3>Client principal</h3><div class="ltoa-grid"><div><b>Identité</b><br>'+esc(principal.civilite)+' '+esc(principal.prenom)+' '+esc(principal.nom)+'</div><div><b>Naissance</b><br>'+esc(principal.dateNaissance||"Non renseignée")+' '+esc(principal.lieuNaissance||"")+'</div><div><b>Coordonnées</b><br>'+esc(principal.telephone||"—")+'<br>'+esc(principal.email||"—")+'</div><div><b>Adresse</b><br>'+esc(principal.adresse||"—")+'<br>'+esc(principal.codePostal)+' '+esc(principal.ville)+'</div></div><h3>Informations à compléter</h3><div class="ltoa-extra"><label>Date de naissance du souscripteur <input id="ltoa-date-naissance" type="date" value="'+esc(principal.dateNaissance||"")+'" required><small>Vérifiez la date de la fiche principale ModulR avant export</small></label><label>Lieu de naissance <input id="ltoa-naissance" type="text" placeholder="Ville de naissance" value="'+esc(principal.lieuNaissance||"") +'"><small>Récupéré de ModulR, modifiable avant export</small></label><label>Pays de rapatriement <input id="ltoa-pays" type="text" placeholder="À renseigner" value="'+esc(principal.paysRapatriement||"")+'"><small>Détection dans les descriptions ModulR, modifiable</small></label><label>Assuré au cours des 12 derniers mois ? <select id="ltoa-12mois"><option value="">À préciser</option><option value="Oui" '+(principal.assure12Mois==="Oui"?"selected":"")+'>Oui</option><option value="Non" '+(principal.assure12Mois==="Non"?"selected":"")+'>Non</option></select><small>Choix manuel si description inconnue</small></label></div><h3>Type Koalah</h3><label style="margin-right:24px"><input type="radio" name="ltoa-type" value="Individuel" '+(family.length?"":"checked")+'> Individuel</label><label><input type="radio" name="ltoa-type" value="Famille" '+(family.length?"checked":"")+'> Famille</label><div id="ltoa-family"><h3>Famille détectée dans Modulr</h3>'+familyHtml+'</div><p class="ltoa-warn">Les champs spécifiques au devis Koalah absents de Modulr resteront à vérifier dans Koalah.</p><div class="ltoa-actions"><button id="ltoa-cancel">Annuler</button><button id="ltoa-send" class="ltoa-primary">Continuer vers Koalah</button></div></div>';
    document.body.appendChild(overlay);

    const refresh=()=>{ const type=overlay.querySelector('input[name="ltoa-type"]:checked').value; overlay.querySelector("#ltoa-family").style.display=type==="Famille"?"block":"none"; };
    overlay.querySelectorAll('input[name="ltoa-type"]').forEach(r=>r.addEventListener("change",refresh)); refresh();
    const updateExtra=()=>{for(const el of [overlay.querySelector("#ltoa-date-naissance"),overlay.querySelector("#ltoa-naissance"),overlay.querySelector("#ltoa-pays"),overlay.querySelector("#ltoa-12mois")]){el.classList.toggle("ltoa-complete",!!clean(el.value));el.classList.toggle("ltoa-missing",!clean(el.value));}};
    overlay.querySelector("#ltoa-date-naissance").addEventListener("input",updateExtra);
    overlay.querySelector("#ltoa-naissance").addEventListener("input",updateExtra);
    overlay.querySelector("#ltoa-pays").addEventListener("input",updateExtra);
    overlay.querySelector("#ltoa-12mois").addEventListener("change",updateExtra);
    updateExtra();
    overlay.querySelector("#ltoa-cancel").onclick=()=>overlay.remove();
    overlay.querySelector("#ltoa-send").onclick=async()=>{
      if (location.href!==page || !row.isConnected || row.getAttribute('data-entity_id')!==estimateId || !estimateIsEligible(row)) {
        overlay.remove();alert("La fiche ou le devis a changé. Rouvrez l’aperçu depuis la ligne voulue.");return;
      }
      const typeContrat=overlay.querySelector('input[name="ltoa-type"]:checked').value;
      const birthInput=overlay.querySelector("#ltoa-date-naissance");
      principal.dateNaissance=normalizedBirthDate(birthInput.value);
      if(!principal.dateNaissance){birthInput.focus();updateExtra();alert("Renseignez une date de naissance valide pour le souscripteur. Aucune date ne sera inventée.");return;}
      principal.lieuNaissance=clean(overlay.querySelector("#ltoa-naissance").value);
      if(!principal.lieuNaissance){overlay.querySelector("#ltoa-naissance").focus();updateExtra();return;}
      principal.paysRapatriement=clean(overlay.querySelector("#ltoa-pays").value);
      principal.assure12Mois=overlay.querySelector("#ltoa-12mois").value;
      // Missing contract answers are allowed: they stay available for manual KOALAH entry.
      let selected=[];
      if(typeContrat==="Famille") selected=[...overlay.querySelectorAll(".ltoa-member:checked")].map(x=>family[Number(x.dataset.i)]);
      const payload={source:{modulrClientId:principal.modulrId,estimateId,url:location.href},typeContrat,principal,conjoint:selected.find(x=>x.relation==="Conjoint")||null,enfants:selected.filter(x=>x.relation==="Enfant")};
      const token=TOKEN_PREFIX+Date.now()+"_"+Math.random().toString(36).slice(2);
      const tab=window.open(KOALAH_NEW+"#"+encodeURIComponent(token),token);
      if(!tab){
        overlay.querySelector("#ltoa-send").textContent="Autorisez les fenêtres pop-up puis réessayez";
        return;
      }
      await GM_setValue(STORE,JSON.stringify({token,created:Date.now(),payload}));
      overlay.remove();
    };
  }

  function findControl(names,labels,root=document) {
    for(const name of names){
      const byName=root.querySelector('[name="'+CSS.escape(name)+'"]'); if(byName) return byName;
      const byId=root.querySelector("#"+CSS.escape(name)); if(byId) return byId;
      const byAria=root.querySelector('[aria-label="'+CSS.escape(name)+'"]'); if(byAria) return byAria;
    }
    const wanted=labels.map(norm);
    for(const label of root.querySelectorAll("label")){
      const t=norm(label.textContent);
      if(!wanted.some(w=>t===w||t.includes(w))) continue;
      if(label.htmlFor){ const linked=document.getElementById(label.htmlFor); if(linked) return linked; }
      const inside=label.querySelector("input,select,textarea,button,[role=combobox],[role=radio]")||label.parentElement?.querySelector("input,select,textarea,button,[role=combobox],[role=radio]");
      if(inside) return inside;
    }
    // fallback par proximité textuelle
    for(const el of root.querySelectorAll("input,select,textarea,button,[role=combobox],[role=radio]")){
      const around=norm(el.getAttribute("aria-label")||el.getAttribute("placeholder")||el.closest("div")?.textContent||"");
      if(wanted.some(w=>around.includes(w))) return el;
    }
    return null;
  }

  function clickChoiceByText(root,value) {
    const wanted=norm(value);
    const aliases = {
      "m":["m","mr","monsieur"],
      "mme":["mme","madame"],
      "mlle":["mlle","mademoiselle"],
      "individuel":["individuel","indiv"],
      "famille":["famille","familial"]
    };
    const candidates=aliases[wanted]||[wanted];
    const nodes=[...root.querySelectorAll('button,[role="radio"],[role="option"],label')];
    const target=nodes.find(n=>{
      const t=norm(n.textContent);
      return candidates.some(a=>t===a||t.startsWith(a+" ")||t.includes(" "+a+" "));
    });
    if(!target) return false;
    target.click();
    target.dispatchEvent(new Event("change",{bubbles:true}));
    return true;
  }

  function setNative(el,value,root=document) {
    if(!el||value==null||value==="") return false;
    const wanted=norm(value);

    if(el.matches('input[type="radio"]')){
      const name=el.name;
      const radios=name?[...root.querySelectorAll('input[type="radio"][name="'+CSS.escape(name)+'"]')]:[el];
      const aliases=wanted==="m"?["m","mr","monsieur"]:wanted==="mme"?["mme","madame"]:wanted==="individuel"?["individuel","indiv"]:wanted==="famille"?["famille","familial"]:[wanted];
      const radio=radios.find(r=>{
        const txt=norm(r.value+" "+(r.closest("label")?.textContent||""));
        return aliases.some(a=>txt.includes(a));
      });
      if(radio){
        radio.click();
        radio.dispatchEvent(new Event("input",{bubbles:true}));
        radio.dispatchEvent(new Event("change",{bubbles:true}));
        return true;
      }
      return clickChoiceByText(root,value);
    }

    if(el.tagName==="SELECT"){
      const aliases=wanted==="m"?["m","mr","monsieur"]:wanted==="mme"?["mme","madame"]:wanted==="individuel"?["individuel","indiv"]:wanted==="famille"?["famille","familial"]:[wanted];
      const opt=[...el.options].find(o=>{
        const txt=norm(o.value+" "+o.textContent);
        return aliases.some(a=>txt===a||txt.includes(a));
      });
      if(!opt) return false;
      const setter=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,"value")?.set;
      if(setter)setter.call(el,opt.value);else el.value=opt.value;
      el.dispatchEvent(new Event("input",{bubbles:true}));
      el.dispatchEvent(new Event("change",{bubbles:true}));
      return true;
    }

    if(el.matches('button,[role="radio"]')){
      if(clickChoiceByText(root,value)) return true;
    }

    if(el.matches('[role="combobox"]')){
      el.click();
      const optionRoot=document;
      const option=[...optionRoot.querySelectorAll('[role="option"],li,button')].find(o=>{
        const t=norm(o.textContent);
        return t===wanted||t.includes(wanted);
      });
      if(option){ option.click(); return true; }
    }

    if(el.tagName==="INPUT"||el.tagName==="TEXTAREA"){
      const proto=el.tagName==="TEXTAREA"?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
      const setter=Object.getOwnPropertyDescriptor(proto,"value")?.set;
      if(setter) setter.call(el,value); else el.value=value;
      el.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"insertText",data:String(value)}));
      el.dispatchEvent(new Event("change",{bubbles:true}));
      el.dispatchEvent(new Event("blur",{bubbles:true}));
      return true;
    }

    return clickChoiceByText(root,value);
  }

  function fill(names,labels,value,root=document){ if(!value) return true; return setNative(findControl(names,labels,root),value,root); }
  function section(regex){ const h=[...document.querySelectorAll("h1,h2,h3,h4,h5,legend,[role=heading]")].find(x=>regex.test(clean(x.textContent))); return h?(h.closest("fieldset,section,article,div")||h.parentElement):null; }
  function fillPerson(person,prefix,root){ if(!person) return []; return [fill([prefix+"civilite"],["Civilité"],person.civilite,root),fill([prefix+"nom"],["Nom"],person.nom,root),fill([prefix+"prenom"],["Prénom"],person.prenom,root),fill([prefix+"dateNaissance"],["Date de naissance"],person.dateNaissance,root),fill([prefix+"lieuNaissance"],["Lieu de naissance","Ville de naissance"],person.lieuNaissance,root)]; }

  // KOALAH is a 3-step React wizard. Never fill controls from another step
  // and never consume the pending payload before reaching the final review.
  const wizardState={busy:false,step:0,finished:false,started:false,lastAction:0,lastUserInput:0};
  const visible=(el)=>!!el&&el.getClientRects().length>0&&!el.disabled;
  function field(label){
    const wanted=norm(label);
    for(const l of document.querySelectorAll("label")){
      if(!visible(l)||norm(l.textContent).replace(/\*/g,"").trim()!==wanted)continue;
      const target=l.htmlFor&&document.getElementById(l.htmlFor);
      if(target&&visible(target))return target;
      // The date input is a sibling of the label's wrapper, not a child.
      // Examine progressively wider ancestors, preferring direct controls.
      for(let box=l.parentElement,depth=0;box&&depth<4;box=box.parentElement,depth++){
        const controls=[...box.querySelectorAll("input,select,textarea,[role=combobox]")].filter(visible);
        if(controls.length===1)return controls[0];
        if(depth>0&&controls.length>1)break;
      }
    }
    return null;
  }
  function normalizedDate(value){ return normalizedBirthDate(value); }
  function valueOf(el){
    if(!el)return "";
    if(el.matches("input[type=checkbox],input[type=radio]"))return el.checked?el.value:"";
    return el.matches("input,select,textarea")?clean(el.value):clean(el.textContent||"");
  }
  const manuallyEditedBirthFields=new WeakSet();
  document.addEventListener("input",event=>{
    if(event.isTrusted&&event.target?.matches?.("input")&&event.target===field("Date de naissance"))manuallyEditedBirthFields.add(event.target);
  },true);
  function writeField(label,value){
    const el=field(label);
    if(!el||!value)return false;
    const isBirth=norm(label)==="date de naissance";
    const converted=isBirth?normalizedDate(value):(el.type==="date"?normalizedDate(value):value);
    if(!converted)return false;
    if(isBirth){
      // KOALAH may prefill today's date. It is NOT a valid import from ModulR.
      // Replace that default with the verified source date, without overwriting user edits.
      if(manuallyEditedBirthFields.has(el))return valueOf(el)===converted;
      if(valueOf(el)===converted)return true;
    }else if(valueOf(el))return true;
    setNative(el,converted);
    return valueOf(el)===converted;
  }
  function selectedCivilite(value){
    const wanted=/^(m|mr|monsieur)$/i.test(clean(value))?"Monsieur":/^(mme|mlle|madame|mademoiselle)$/i.test(clean(value))?"Madame":"";
    if(!wanted)return false;
    const group=[...document.querySelectorAll('[role="group"][aria-label]')].find(g=>norm(g.getAttribute("aria-label"))==="civilite");
    const button=group&&[...group.querySelectorAll("button")].find(b=>norm(b.textContent)===norm(wanted));
    if(!button)return false;
    if(button.getAttribute("aria-pressed")!=="true")button.click();
    return true;
  }
  function wizardStep(){
    const text=clean(document.querySelector("main")?.textContent||"");
    const m=text.match(/Étape\s*([123])\s*sur\s*3/i);
    if(m)return Number(m[1]);
    const active=[...document.querySelectorAll("main button")].find(b=>norm(b.textContent)==="identite"&&b.className.includes("bg-blue-600"));
    return active?1:0;
  }
  function requiredMissing(){
    const missing=[];
    for(const l of document.querySelectorAll("main label")){
      if(!visible(l)||!l.querySelector(".text-blue-600")&&!/\*/.test(l.textContent))continue;
      const label=clean(l.textContent).replace(/\*/g,"").trim();
      if(norm(label)==="civilite"){
        const g=document.querySelector('[role="group"][aria-label="Civilité"]');
        if(g&&![...g.querySelectorAll("button")].some(b=>b.getAttribute("aria-pressed")==="true"))missing.push(label);
        continue;
      }
      const el=l.htmlFor?document.getElementById(l.htmlFor):l.parentElement?.querySelector("input,select,textarea,[role=combobox]");
      if(el&&visible(el)&&!valueOf(el))missing.push(label);
    }
    return [...new Set(missing)];
  }
  function nextButton(){
    return [...document.querySelectorAll("main button")].find(b=>visible(b)&&norm(b.textContent)==="suivant");
  }
  function showPause(message){
    const status=document.querySelector("#ltoa-k-status");
    if(status)status.textContent=message;
    const step=Math.max(1,Math.min(3,wizardStep()||wizardState.step||1));
    const progress=document.querySelector("#ltoa-k-progress");
    if(progress)progress.style.width=(step===3?100:(step-1)*33.33)+"%";
    const stepLabel=document.querySelector("#ltoa-k-step");
    if(stepLabel)stepLabel.textContent="Étape "+step+" / 3";
    const missing=document.querySelector("#ltoa-k-missing-list");
    if(missing){
      const empty=[...document.querySelectorAll("main .ltoa-k-missing")].slice(0,4).map(el=>{
        const label=el.closest("div")?.querySelector("label")?.textContent||el.getAttribute("aria-label")||"Champ requis";
        return clean(label).replace(/\*/g,"");
      });
      const radio=document.querySelector('main input[name="aAssuranceDerniers12Mois"]:checked');
      if(step===3&&!radio)empty.push("Assurance obsèques : Oui / Non");
      missing.textContent=empty.length?"À compléter : "+[...new Set(empty)].join(" · "):"Champs obligatoires vérifiés";
    }
  }
  async function fillStep1(p){
    // Change one React-controlled field per render to avoid stale state resets.
    selectedCivilite(p.civilite);
    await sleep(100);
    for(const [label,value] of [["Nom",p.nom],["Prénom",p.prenom],["Lieu de naissance",p.lieuNaissance]]){
      const el=field(label);
      if(el&&!valueOf(el)&&value){writeField(label,value);await sleep(150);}
    }
    // Always correct KOALAH's default birth date, even when already populated.
    // React can rerender the input; subsequent passes reconcile the expected source date.
    const expected=normalizedDate(p.dateNaissance);
    if(expected){
      writeField("Date de naissance",expected);
      await sleep(200);
    }

  }
  function stepOneMissing(){
    const result=[];
    const group=document.querySelector('[role="group"][aria-label="Civilité"]');
    if(!group||![...group.querySelectorAll("button")].some(b=>b.getAttribute("aria-pressed")==="true"))result.push("Civilité");
    for(const label of ["Nom","Prénom","Date de naissance","Lieu de naissance"]){
      const el=field(label);
      if(!el||!valueOf(el))result.push(label);
      else if(el.type==="date"&&(!/^\d{4}-\d{2}-\d{2}$/.test(el.value)||!el.checkValidity()))result.push(label);
    }
    return result;
  }
  function fillStep2(p){
    // KOALAH controls use distinct values from ModulR display labels.
    for(const [key,val] of [["Email",p.email],["E-mail",p.email],["Adresse",p.adresse],["Code postal",p.codePostal],["Ville",p.ville]])writeField(key,val);
    const phone=document.querySelector('main input[type="tel"][aria-label="Numéro de téléphone"]')||document.querySelector('main input[autocomplete="tel"]');
    if(phone&&visible(phone)&&!phone.value&&p.telephone)setNative(phone,p.telephone);
    const situation=norm(p.situationFamiliale);
    const situationMap={"celibataire":"Celibataire","celibataire(e)":"Celibataire","concubin":"Concubin","concubin(e)":"Concubin","pacse":"Pacse","pacse(e)":"Pacse","marie":"Marie","marie(e)":"Marie","veuf":"Veuf","veuve":"Veuf","veuf / veuve":"Veuf","divorce":"Divorce","divorce(e)":"Divorce"};
    const status=[...document.querySelectorAll("main select")].find(el=>[...el.options].some(o=>o.value==="Marie")&&[...el.options].some(o=>o.value==="Celibataire"));
    if(status&&visible(status)&&!status.value){
      const mapped=situationMap[situation]||situationMap[Object.keys(situationMap).find(k=>situation.startsWith(k))]||"";
      if(mapped)setNative(status,mapped);
    }
    // Default to general Social Security; an explicit ModulR exception overrides.
    const social=field("Régime social")||field("Régime de sécurité sociale")||field("Régime obligatoire");
    if(social&&visible(social)&&!valueOf(social)){
      if(social.tagName==="SELECT"){
        const wished=norm(p.regimeSocialKoalah||"Sécurité sociale");
        const opt=[...social.options].find(o=>norm(o.textContent)===wished||norm(o.value)===wished)
          ||(wished==="securite sociale"?[...social.options].find(o=>/securite sociale|regime general/i.test(norm(o.textContent))):null);
        if(opt)setNative(social,opt.value);
      }else setNative(social,p.regimeSocialKoalah||"Sécurité sociale");
    }
  }
  function contractButton(type){
    const heading=[...document.querySelectorAll("main label")].find(e=>norm(e.textContent).startsWith("type de contrat"));
    const block=heading?.parentElement;
    if(!block)return null;
    return [...block.querySelectorAll("button")].find(b=>[...b.querySelectorAll("span.font-bold")].some(span=>norm(span.textContent)===norm(type)))||null;
  }
  async function selectContractType(type){
    const target=contractButton(type);
    if(!target)return false;
    if(!target.className.includes("border-blue-300")){
      target.click();
      await sleep(500);
    }
    return !!contractButton(type)?.className.includes("border-blue-300");
  }
  function familySection(){
    const title=[...document.querySelectorAll("main h4")].find(h=>norm(h.textContent)==="composition familiale");
    return title?.closest(".rounded-2xl")||null;
  }
  function familyAddButton(type){
    const box=familySection();
    return [...(box?.querySelectorAll("button")||[])].find(b=>norm(b.textContent)==="ajouter un "+type)||null;
  }
  async function createFamilyFields(payload){
    let box=familySection();
    if(!box)return false;
    if(payload.conjoint&&/aucun conjoint/i.test(box.textContent)){
      const add=familyAddButton("conjoint");
      if(add){add.click();await sleep(450);}
    }
    box=familySection();
    const countLabel=[...box.querySelectorAll("h5")].find(e=>norm(e.textContent)==="enfants");
    const childBox=countLabel?.closest(".rounded-xl");
    const current=Number(childBox?.querySelector("span.rounded-full")?.textContent?.trim()||0);
    for(let i=current;i<(payload.enfants||[]).length;i++){
      const add=familyAddButton("enfant");
      if(!add)break;
      add.click();
      await sleep(400);
    }
    return true;
  }
  function familyCard(kind,index=0){
    const box=familySection();
    if(!box)return null;
    if(kind==="conjoint"){
      return [...box.querySelectorAll("h5")].find(h=>norm(h.textContent)==="conjoint(e)")?.closest(".relative.rounded-xl")||null;
    }
    return [...box.querySelectorAll("p")].find(p=>norm(p.textContent)==="enfant "+(index+1))?.closest(".relative.rounded-xl")||null;
  }
  function familyInput(card,label){
    if(!card)return null;
    const lbl=[...card.querySelectorAll("label")].find(l=>norm(l.textContent).replace(/\*/g,"").trim()===norm(label));
    return lbl?.parentElement?.querySelector("input,select")||null;
  }
  async function fillFamilyPerson(person,kind,index=0){
    const card=familyCard(kind,index);
    if(!card||!person)return;
    const civ=/^(mme|mlle|madame)$/i.test(clean(person.civilite))?"MME":/^(m|mr|monsieur)$/i.test(clean(person.civilite))?"M":"";
    const fields=[
      ["Civilité",civ],["Nom",person.nom],["Prénom",person.prenom],
      ["Date de naissance",normalizedDate(person.dateNaissance)],
      ["Lieu de naissance",person.lieuNaissance],
      ["Régime ASAF",/tns/i.test(person.regimeSocial)?"TNS":/agricole|msa/i.test(person.regimeSocial)?"AGR":/alsace|moselle/i.test(person.regimeSocial)?"ALS":"GENE"]
    ];
    for(const [label,value] of fields){
      const el=familyInput(card,label);
      if(!el||!value)continue;
      // For selects, the default first option is not a confirmed user value.
      if(el.tagName!=="SELECT"&&valueOf(el))continue;
      if(el.tagName==="SELECT"&&el.value===value)continue;
      setNative(el,value);
      await sleep(95);
    }
  }
  function highlightMissingFields(){
    const scope=document.querySelector("main");
    if(!scope)return;
    for(const label of scope.querySelectorAll("label")){
      const caption=norm(label.textContent).replace(/\*/g,"").trim();
      const el=label.parentElement?.querySelector("input,select,textarea");
      if(!el||!visible(el))continue;
      const isRequired=!!label.querySelector(".text-blue-600")||/\*/.test(label.textContent);
      // Do not flag optional passport fields or capital values chosen by the user.
      const isEmpty=!clean(el.value);
      const missing=isRequired&&isEmpty;
      el.classList.toggle("ltoa-k-missing",missing);
      label.classList.toggle("ltoa-k-label-missing",missing);
    }
  }
  async function fillStep3(payload){
    if(!await selectContractType(payload.typeContrat)){
      showPause("Type de contrat "+payload.typeContrat+" introuvable.");
      return false;
    }
    if(payload.typeContrat==="Famille"){
      if(!await createFamilyFields(payload)){
        showPause("Composition familiale introuvable.");
        return false;
      }
      if(payload.conjoint)await fillFamilyPerson(payload.conjoint,"conjoint");
      for(let i=0;i<payload.enfants.length;i++)await fillFamilyPerson(payload.enfants[i],"enfant",i);
    }
    const p=payload.principal;
    for(const [key,val] of [["Pays de rapatriement",p.paysRapatriement],["Pays de destination",p.paysRapatriement]])writeField(key,val);
    const response=norm(p.assure12Mois);
    if(response==="oui"||response==="non"){
      const radio=document.querySelector('main input[type="radio"][name="aAssuranceDerniers12Mois"][value="'+response+'"]');
      if(radio&&!radio.checked)radio.click();
      await sleep(120);
      if(radio&&!radio.checked)showPause("Assurance obsèques 12 mois : sélection non confirmée.");
    }
    highlightMissingFields();
    showPause("Données famille importées. Champs obligatoires encore vides en rouge : complétez-les et choisissez le capital obsèques. Aucune validation automatique.");
    return true;
  }
  async function advanceWizard(payload){
    if(wizardState.busy||wizardState.finished)return;
    wizardState.busy=true;
    try{
      const step=wizardStep();
      if(!step){showPause("Formulaire KOALAH en cours de chargement.");return;}
      wizardState.step=step;
      if(step===1){
          if(!normalizedBirthDate(payload.principal.dateNaissance)){
            showPause("Date de naissance du souscripteur absente ou invalide dans ModulR : import suspendu. Ne pas utiliser la date du jour.");
            return;
          }
          await fillStep1(payload.principal);
        }
      if(step===2)fillStep2(payload.principal);
      if(step===3){
        const selected=await fillStep3(payload);
        if(selected){wizardState.finished=true;await GM_deleteValue(STORE);}
        return;
      }
      const missing=step===1?stepOneMissing():requiredMissing();
      if(step===1){
        const actual=normalizedBirthDate(valueOf(field("Date de naissance")));
        const expected=normalizedBirthDate(payload.principal.dateNaissance);
        if(actual!==expected){showPause("Date de naissance KOALAH différente de ModulR : passage bloqué. Vérifiez la saisie.");return;}
      }
      if(missing.length){
        showPause("Étape "+step+" : renseigne "+missing.join(", ")+". La reprise est automatique après saisie.");
        return;
      }
      const next=nextButton();
      if(!next){showPause("Bouton Suivant introuvable à l'étape "+step+".");return;}
      if(Date.now()-wizardState.lastAction<450)return;
      // Do not navigate away while the user is still typing (React fields update per keystroke).
      if(Date.now()-wizardState.lastUserInput<450)return;
      const focused=document.activeElement;
      if(focused&&focused.matches('main input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"]),main textarea')&&Date.now()-wizardState.lastUserInput<750)return;
      wizardState.lastAction=Date.now();
      showPause("Étape "+step+" complète : passage à la suite...");
      next.click();
    }catch(e){console.error("[LTOA Modulr → Koalah] assistant",e);showPause("Import suspendu : "+e.message);}
    finally{wizardState.busy=false;}
  }
  async function importIntoKoalah(payload){
    if(wizardState.started)return;
    wizardState.started=true;
    injectStyle();
    const banner=document.createElement("div");
    banner.id="ltoa-k-banner";
    banner.innerHTML='<div style="display:flex;justify-content:space-between;gap:8px"><b>Import KOALAH</b><span id="ltoa-k-step">Étape 1 / 3</span></div><div style="height:5px;background:#e2e8f0;border-radius:6px;margin:8px 0;overflow:hidden"><div id="ltoa-k-progress" style="height:100%;width:0%;background:#2563eb;transition:width .35s"></div></div><div style="font-weight:600">'+esc(payload.principal.prenom)+" "+esc(payload.principal.nom)+'</div><span id="ltoa-k-missing-list"></span><span id="ltoa-k-status">Initialisation...</span>';
    document.body.appendChild(banner);
    let timer;
    const request=()=>{
      if(wizardState.finished)return;
      clearTimeout(timer);
      timer=setTimeout(()=>advanceWizard(payload),100);
    };
    const observer=new MutationObserver(request);
    observer.observe(document.querySelector("main")||document.body,{subtree:true,childList:true,attributes:true,attributeFilter:["value","aria-pressed","disabled"]});
    document.addEventListener("input",e=>{if(e.isTrusted&&e.target?.matches?.('input:not([type="radio"]):not([type="checkbox"]),textarea'))wizardState.lastUserInput=Date.now();highlightMissingFields();request();},true);
    document.addEventListener("change",()=>{highlightMissingFields();request();},true);
    document.addEventListener("click",request,true);
    // Poll as a fallback when React only updates properties, or native date input
    // and button transitions do not emit the expected DOM mutations.
    const poll=setInterval(()=>{highlightMissingFields();if(wizardState.finished){clearInterval(poll);observer.disconnect();return;}advanceWizard(payload);},400);
    request();
  }

  function koalahButton(label){
    const button=document.createElement("button");
    button.type="button";
    button.className="ui_button ltoa-k-row-btn";
    button.title="Exporter ce client vers KOALAH";
    button.innerHTML='<img alt="" src="https://plateforme.ltoa-assurances.fr/brand/koalah/koalah-mark.png"><span>'+label+'</span>';
    button.addEventListener("click",event=>{
      event.preventDefault();
      event.stopPropagation();
      const row = button.closest('tr[data-class_name="EstimateData"]');
      if (!row?.isConnected || !estimateIsEligible(row)) return;
      openReview(row).catch(error=>console.error("[KOALAH] Export impossible",error));
    });
    return button;
  }
  function estimateIsEligible(row) {
    const table = row.closest('table');
    if (!table || !/^[1-9]\d*$/.test(row.getAttribute('data-entity_id') || '')) return false;
    const columns = [...row.children];
    // Une ligne de descriptif prolonge la première cellule, sans décaler la colonne produit.
    const extra = row.nextElementSibling;
    const described = columns[0]?.matches('td.multiple_row_cell[rowspan="2"]') &&
      extra?.matches('tr.element_toggle_by_previous.over_second_line:not([data-class_name])') &&
      extra.children.length===1 && extra.firstElementChild?.tagName==='TD' &&
      Number(extra.firstElementChild.getAttribute('colspan'))===columns.length;
    if (columns.some((c,i) => Number(c.getAttribute('colspan') || 1)!==1 ||
        (Number(c.getAttribute('rowspan') || 1)!==1 && !(i===0 && described)))) return false;
    const headings = [...table.querySelectorAll('tr')].filter(tr =>
      tr.closest('table') === table && [...tr.children].some(el => el.tagName === 'TH'));
    const matches = [];
    for (const tr of headings) {
      const cells = [...tr.children];
      if (cells.length !== columns.length || cells.some(c =>
        Number(c.getAttribute('colspan') || 1) !== 1 || Number(c.getAttribute('rowspan') || 1) !== 1)) continue;
      cells.forEach((c,i) => {
        if (/^type (?:de|du) devis$/.test(norm(ltoaLines(c).join(' ')))) matches.push(i);
      });
    }
    return matches.length === 1 && /\brapatriement\b/i.test(norm(ltoaLines(columns[matches[0]]).join(' ')));
  }

  function injectEstimateButtons(){
    if(!location.pathname.endsWith("/clients_card.php")) return;
    document.querySelectorAll('.ltoa-k-row-btn').forEach(button => {
      const row = button.closest('tr[data-class_name="EstimateData"][data-entity_id]');
      if (!row || !estimateIsEligible(row)) button.remove();
    });
    for(const row of document.querySelectorAll('tr[data-class_name="EstimateData"][data-entity_id]')){
      if(row.querySelector(".ltoa-k-row-btn") || !estimateIsEligible(row)) continue;
      const actions = [...row.children].filter(c => c.matches("td.icons_cell"));
      if (actions.length === 1) actions[0].appendChild(koalahButton("KOALAH"));
    }
    document.getElementById("ltoa-k-fallback")?.remove();
  }
  async function init(){
    if(location.hostname==="courtage.modulr.fr"){
      injectStyle();
      injectEstimateButtons();
      let timer;
      new MutationObserver(mutations => {
        if (!mutations.some(m => m.target.parentElement?.closest('table') || m.target.matches?.('table') ||
            [...m.addedNodes].some(n => n.matches?.('table') || n.querySelector?.('table')))) return;
        clearTimeout(timer);
        timer = setTimeout(injectEstimateButtons,150);
      }).observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['data-class_name','data-entity_id','colspan','rowspan']});
      return;
    }
    if(location.hostname==="plateforme.ltoa-assurances.fr"){
      // Persist this import identity in its own tab across KOALAH login redirects.
      const fragment=decodeURIComponent(location.hash.slice(1));
      const named=String(window.name||"");
      const stored=sessionStorage.getItem("ltoa-koalah-tab-token")||"";
      const token=[fragment,named,stored].find(t=>t.startsWith(TOKEN_PREFIX))||"";
      if(!token)return;
      sessionStorage.setItem("ltoa-koalah-tab-token",token);
      let pending;
      for(let i=0;i<25;i++){
        try{pending=JSON.parse(await GM_getValue(STORE,"")||"null");}catch(_){pending=null;}
        if(pending?.token===token)break;
        await sleep(200);
      }
      if(pending?.token!==token)return;
      if(Date.now()-pending.created>MAX_IMPORT_AGE){
        sessionStorage.removeItem("ltoa-koalah-tab-token");
        if(window.name===token)window.name="";
        await GM_deleteValue(STORE);
        return;
      }
      const login=["/login","/connexion","/signin","/auth"].some(p=>location.pathname===p||location.pathname.startsWith(p+"/"))
        ||!!document.querySelector('input[type="password"]');
      if(login){
        // Wait for the user to sign in; do not force navigation on the login page.
        return;
      }
      if(location.pathname!=="/clients/nouveau"){
        location.replace(KOALAH_NEW+"#"+encodeURIComponent(token));
        return;
      }
      if(location.hash)history.replaceState(history.state,"",location.pathname+location.search);
      try{
        await sleep(700);
        await importIntoKoalah(pending.payload);
        sessionStorage.removeItem("ltoa-koalah-tab-token");
        if(window.name===token)window.name="";
      }catch(e){console.error("[LTOA Modulr → Koalah]",e);}

    }
  }
  init();
})();
