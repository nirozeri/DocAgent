import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { CodeLevelDoc, DocumentationModel } from "../models/index.js";
import type { RunLog } from "../reporters/run-log-collector.js";

export async function renderHtml(model: DocumentationModel, outputDir: string, runLog?: RunLog): Promise<string[]> {
  const htmlDir = path.join(outputDir, "html");
  await fsp.mkdir(htmlDir, { recursive: true });

  const navItems = buildNavItems(model, !!runLog);
  const pages: Array<{ path: string; title: string; content: string }> = [];

  if (model.projectOverview) {
    pages.push({ path: "index.html", title: model.projectOverview.name, content: renderOverview(model) });
  }

  for (const doc of model.fileDocs) {
    const htmlPath = "files/" + doc.path.replace(/\.[^.]+$/, ".html");
    const absoluteFilePath = model.projectOverview ? `${runLog?.initialization.repoPath ?? ""}/${doc.path}` : doc.path;
    pages.push({ path: htmlPath, title: doc.path, content: renderFile(doc, absoluteFilePath) });
  }

  if (model.architecture) {
    pages.push({ path: "architecture.html", title: "Architecture", content: renderArchitecture(model) });
  }
  if (model.apiDoc) {
    pages.push({ path: "api.html", title: "API", content: renderApi(model) });
  }
  if (model.infrastructure) {
    pages.push({ path: "infrastructure.html", title: "Infrastructure", content: renderInfra(model) });
  }
  if (runLog) {
    pages.push({ path: "run-log.html", title: "Run Log", content: renderRunLog(runLog) });
  }

  const written: string[] = [];
  for (const page of pages) {
    const fullPath = path.join(htmlDir, page.path);
    // File names come from the documented repository: never write outside the site folder.
    if (!fullPath.startsWith(htmlDir + path.sep)) continue;
    written.push(path.resolve(fullPath));
    await fsp.mkdir(path.dirname(fullPath), { recursive: true });
    const depth = page.path.split("/").length - 1;
    const rootPath = depth > 0 ? "../".repeat(depth) : "./";
    await fsp.writeFile(fullPath, wrapPage(page.title, page.content, navItems, rootPath), "utf-8");
  }

  const searchData = model.fileDocs.map((d) => ({ path: d.path, summary: d.summary, fns: d.functions.map((f) => f.name) }));
  const searchPath = path.join(htmlDir, "search-index.json");
  await fsp.writeFile(searchPath, JSON.stringify(searchData), "utf-8");
  written.push(path.resolve(searchPath));
  return written;
}

interface NavItem { label: string; href: string; children?: NavItem[] }

function buildNavItems(model: DocumentationModel, hasRunLog: boolean): NavItem[] {
  const items: NavItem[] = [{ label: "Overview", href: "index.html" }];

  if (model.architecture) items.push({ label: "Architecture", href: "architecture.html" });
  if (model.apiDoc) items.push({ label: "API", href: "api.html" });
  if (model.infrastructure) items.push({ label: "Infrastructure", href: "infrastructure.html" });
  if (hasRunLog) items.push({ label: "Run Log", href: "run-log.html" });

  // Group files by directory
  const tree = new Map<string, string[]>();
  for (const doc of model.fileDocs) {
    const dir = path.dirname(doc.path);
    if (!tree.has(dir)) tree.set(dir, []);
    tree.get(dir)!.push(doc.path);
  }

  const fileItems: NavItem[] = [];
  for (const [dir, files] of Array.from(tree.entries()).sort()) {
    const children = files.map((f) => ({
      label: path.basename(f),
      href: "files/" + urlPath(f.replace(/\.[^.]+$/, ".html")),
    }));
    fileItems.push({ label: dir === "." ? "root" : dir, href: "#", children });
  }
  items.push({ label: "Files", href: "#", children: fileItems });
  return items;
}

function renderOverview(model: DocumentationModel): string {
  const o = model.projectOverview!;
  let h = `<div class="hero"><h1>${esc(o.name)}</h1><p class="subtitle">${esc(o.description)}</p></div>`;
  h += `<div class="stats-grid">`;
  h += `<div class="stat-card"><span class="stat-value">${o.fileCount}</span><span class="stat-label">Files</span></div>`;
  h += `<div class="stat-card"><span class="stat-value">${o.moduleCount}</span><span class="stat-label">Modules</span></div>`;
  h += `<div class="stat-card"><span class="stat-value">${o.techStack.length}</span><span class="stat-label">Technologies</span></div>`;
  h += `</div>`;
  h += `<section><h2>Tech Stack</h2><div class="tag-list">${o.techStack.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div></section>`;
  if (o.entryPoints.length > 0) {
    h += `<section><h2>Entry Points</h2><ul class="entry-list">${o.entryPoints.map((e) => `<li><code>${esc(e)}</code></li>`).join("")}</ul></section>`;
  }
  if (model.dependencyGraph.length > 0) {
    const edgeCount = model.dependencyGraph.length;
    const direction = edgeCount > 20 ? "LR" : "TD"; // Left-to-right for large graphs
    const maxEdges = 80;
    const edges = model.dependencyGraph.slice(0, maxEdges);
    const truncated = edgeCount > maxEdges ? `<p class="graph-note">Showing ${maxEdges} of ${edgeCount} dependencies</p>` : "";

    h += `<section><h2>Dependency Graph <span class="count">(${edgeCount} connections)</span></h2>`;
    h += `<div class="graph-controls"><button onclick="zoomGraph(1.2)" title="Zoom in">➕</button><button onclick="zoomGraph(0.8)" title="Zoom out">➖</button><button onclick="zoomGraph(0)" title="Reset">↺</button></div>`;
    h += `<div class="graph-container" id="dep-graph"><pre class="mermaid">graph ${direction}\n`;
    for (const d of edges) {
      h += `  ${sanitize(d.from)}["${esc(d.from)}"] --> ${sanitize(d.to)}["${esc(d.to)}"]\n`;
    }
    h += `</pre></div>${truncated}</section>`;
  }
  return h;
}

function renderFile(doc: CodeLevelDoc, absolutePath?: string): string {
  let h = `<div class="page-header"><span class="badge">${esc(doc.language)}</span><h1>${esc(doc.path)}</h1></div>`;
  if (absolutePath) {
    const folderPath = absolutePath.split("/").slice(0, -1).join("/");
    const fileUrl = (p: string) => esc(pathToFileURL(p).href);
    h += `<div class="file-location"><span class="location-label">📁</span> <a href="${fileUrl(absolutePath)}" class="location-path">${esc(absolutePath)}</a><a href="${fileUrl(folderPath)}" class="open-folder-btn" title="Open containing folder">Open in folder</a></div>`;
  }
  h += `<div class="summary-box">${formatSummary(doc.summary)}</div>`;

  if (doc.functions.length > 0) {
    h += `<section><h2>Functions <span class="count">(${doc.functions.length})</span></h2>`;
    for (const fn of doc.functions) {
      h += `<div class="item-card">`;
      h += `<div class="item-header"><code class="signature">${esc(fn.signature)}</code></div>`;
      h += `<p class="item-desc">${esc(fn.description)}</p>`;
      if (fn.params.length > 0) {
        h += `<table class="params-table"><thead><tr><th>Parameter</th><th>Type</th></tr></thead><tbody>`;
        for (const p of fn.params) {
          h += `<tr><td><code>${esc(p.name)}</code>${p.optional ? ' <span class="optional">optional</span>' : ""}</td><td><code>${esc(p.type)}</code></td></tr>`;
        }
        h += `</tbody></table>`;
      }
      h += `<div class="returns"><strong>Returns:</strong> <code>${esc(fn.returnType)}</code></div>`;
      h += `</div>`;
    }
    h += `</section>`;
  }

  if (doc.classes.length > 0) {
    h += `<section><h2>Classes <span class="count">(${doc.classes.length})</span></h2>`;
    for (const cls of doc.classes) {
      h += `<div class="item-card class-card"><h3>${esc(cls.name)}</h3><p class="item-desc">${esc(cls.description)}</p>`;
      if (cls.methods.length > 0) {
        h += `<h4>Methods</h4>`;
        for (const m of cls.methods) {
          h += `<div class="method"><code class="signature">${esc(m.signature)}</code><p>${esc(m.description)}</p></div>`;
        }
      }
      h += `</div>`;
    }
    h += `</section>`;
  }
  return h;
}

function renderArchitecture(model: DocumentationModel): string {
  const arch = model.architecture!;
  const extra = arch as unknown as { overview?: string; componentDescriptions?: Array<{ name: string; description: string; role: string }>; dataFlow?: string };

  let h = `<div class="hero"><h1>🏗️ Architecture</h1><p class="subtitle">System design and architectural decisions</p></div>`;

  // Overview section
  if (extra.overview) {
    h += `<section><h2>Overview</h2><div class="summary-box">${formatSummary(extra.overview)}</div></section>`;
  }

  // Patterns
  if (arch.patterns.length > 0) {
    h += `<section><h2>Architectural Patterns</h2><div class="tag-list">${arch.patterns.map((p) => `<span class="tag">${esc(p)}</span>`).join("")}</div></section>`;
  }

  // Data Flow
  if (extra.dataFlow) {
    h += `<section><h2>Data Flow</h2><div class="summary-box">${formatSummary(extra.dataFlow)}</div></section>`;
  }

  // Components
  if (extra.componentDescriptions && extra.componentDescriptions.length > 0) {
    h += `<section><h2>Components</h2>`;
    for (const comp of extra.componentDescriptions) {
      h += `<div class="item-card"><div class="item-header"><strong>${esc(comp.name)}</strong><span class="badge">${esc(comp.role)}</span></div>`;
      h += `<p class="item-desc">${esc(comp.description)}</p></div>`;
    }
    h += `</section>`;
  } else if (arch.components.length > 0) {
    h += `<section><h2>Modules</h2><div class="tag-list">${arch.components.map((c) => `<span class="tag">${esc(c)}</span>`).join("")}</div></section>`;
  }

  // Design Decisions
  if (arch.decisions.length > 0) {
    h += `<section><h2>Design Decisions</h2>`;
    for (const d of arch.decisions) {
      h += `<div class="item-card"><div class="item-header"><strong>${esc(d.title)}</strong><span class="badge ${d.inferred ? "badge-ai" : "badge-doc"}">${d.inferred ? "🤖 Inferred" : "📝 Documented"}</span></div>`;
      if (d.rationale) h += `<p class="item-desc">${esc(d.rationale)}</p>`;
      if (d.context && d.context !== "Inferred from code analysis") h += `<p class="item-desc" style="font-size:0.8rem;color:var(--text-muted)">${esc(d.context)}</p>`;
      h += `</div>`;
    }
    h += `</section>`;
  }

  return h;
}

function renderApi(model: DocumentationModel): string {
  const api = model.apiDoc!;
  let h = `<div class="page-header"><h1>API Documentation</h1></div>`;
  for (const ep of api.endpoints) {
    h += `<div class="item-card"><div class="item-header"><span class="method-badge method-${ep.method.toLowerCase()}">${esc(ep.method)}</span><code>${esc(ep.path)}</code></div>`;
    h += `<p class="item-desc">${esc(ep.description)}</p>`;
    if (ep.example) h += `<pre class="code-block">${esc(ep.example)}</pre>`;
    h += `</div>`;
  }
  return h;
}

function renderInfra(model: DocumentationModel): string {
  const infra = model.infrastructure!;
  let h = `<div class="page-header"><h1>Infrastructure</h1></div>`;
  if (infra.resources.length > 0) {
    h += `<section><h2>Resources</h2><table class="data-table"><thead><tr><th>Type</th><th>Name</th></tr></thead><tbody>`;
    for (const r of infra.resources) h += `<tr><td><span class="tag">${esc(r.type)}</span></td><td>${esc(r.name)}</td></tr>`;
    h += `</tbody></table></section>`;
  }
  if (infra.pipelines.length > 0) {
    h += `<section><h2>CI/CD Pipelines</h2>`;
    for (const p of infra.pipelines) {
      h += `<div class="item-card"><h3>${esc(p.file)}</h3><p><strong>Trigger:</strong> ${esc(p.trigger)}</p><p><strong>Stages:</strong> ${p.stages.map((s) => `<span class="tag">${esc(s)}</span>`).join(" → ")}</p></div>`;
    }
    h += `</section>`;
  }
  return h;
}

function wrapPage(title: string, content: string, navItems: NavItem[], rootPath: string): string {
  return `<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} — DocAgent</title>
<style>
:root{--bg:#ffffff;--bg-secondary:#f8f9fa;--bg-tertiary:#e9ecef;--text:#212529;--text-muted:#6c757d;--border:#dee2e6;--primary:#0d6efd;--primary-light:#e7f1ff;--accent:#6f42c1;--success:#198754;--radius:8px;--shadow:0 1px 3px rgba(0,0,0,0.08);--shadow-lg:0 4px 12px rgba(0,0,0,0.1)}
[data-theme="dark"]{--bg:#1a1a2e;--bg-secondary:#16213e;--bg-tertiary:#0f3460;--text:#e0e0e0;--text-muted:#a0a0a0;--border:#2a2a4a;--primary:#4dabf7;--primary-light:#1a3a5c;--shadow:0 1px 3px rgba(0,0,0,0.3);--shadow-lg:0 4px 12px rgba(0,0,0,0.4)}
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:var(--bg);color:var(--text);line-height:1.6}
.layout{display:flex;min-height:100vh}
.sidebar{width:280px;background:var(--bg-secondary);border-right:1px solid var(--border);position:fixed;height:100vh;overflow-y:auto;padding:1.5rem 0;transition:transform 0.3s}
.sidebar-header{padding:0 1.5rem 1rem;border-bottom:1px solid var(--border);margin-bottom:1rem;display:flex;align-items:center;justify-content:space-between}
.sidebar-header h2{font-size:1.1rem;font-weight:700;color:var(--primary)}
.theme-toggle{background:none;border:1px solid var(--border);border-radius:var(--radius);padding:0.3rem 0.5rem;cursor:pointer;font-size:0.9rem}
.search-box{margin:0 1rem 1rem;position:relative}
.search-box input{width:100%;padding:0.5rem 0.75rem;border:1px solid var(--border);border-radius:var(--radius);background:var(--bg);color:var(--text);font-size:0.85rem}
.search-box input:focus{outline:none;border-color:var(--primary);box-shadow:0 0 0 3px var(--primary-light)}
.nav-section{padding:0 0.75rem}
.nav-section>summary,.nav-item{display:block;padding:0.35rem 0.75rem;font-size:0.85rem;color:var(--text);text-decoration:none;border-radius:var(--radius);cursor:pointer}
.nav-item:hover,.nav-section>summary:hover{background:var(--bg-tertiary)}
.nav-item.active{background:var(--primary-light);color:var(--primary);font-weight:600}
.nav-group{list-style:none;padding-left:0.5rem;margin-top:0.25rem}
.nav-group-title{font-size:0.75rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--text-muted);padding:0.75rem 0.75rem 0.25rem}
details>summary{list-style:none}
details>summary::before{content:"▸";margin-right:0.5rem;font-size:0.7rem}
details[open]>summary::before{content:"▾"}
main{margin-left:280px;padding:2.5rem 3rem;max-width:960px;flex:1}
.hero{margin-bottom:2rem}
.hero h1{font-size:2rem;font-weight:800;margin-bottom:0.5rem}
.subtitle{font-size:1.1rem;color:var(--text-muted)}
.stats-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:1rem;margin:1.5rem 0}
.stat-card{background:var(--bg-secondary);border:1px solid var(--border);border-radius:var(--radius);padding:1.25rem;text-align:center;box-shadow:var(--shadow)}
.stat-value{display:block;font-size:2rem;font-weight:800;color:var(--primary)}
.stat-label{font-size:0.8rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.05em}
section{margin:2rem 0}
h2{font-size:1.4rem;font-weight:700;margin-bottom:1rem;padding-bottom:0.5rem;border-bottom:2px solid var(--bg-tertiary)}
h2 .count{font-size:0.85rem;font-weight:400;color:var(--text-muted)}
.page-header{margin-bottom:1.5rem;display:flex;align-items:center;gap:0.75rem;flex-wrap:wrap}
.page-header h1{font-size:1.5rem}
.badge{display:inline-block;padding:0.2rem 0.6rem;border-radius:99px;font-size:0.7rem;font-weight:600;text-transform:uppercase;letter-spacing:0.03em;background:var(--primary-light);color:var(--primary)}
.badge-ai{background:#fff3cd;color:#856404}
.badge-doc{background:#d1e7dd;color:#0f5132}
.tag-list{display:flex;flex-wrap:wrap;gap:0.5rem}
.tag{display:inline-block;padding:0.25rem 0.75rem;background:var(--bg-tertiary);border-radius:99px;font-size:0.8rem;font-weight:500}
.summary-box{background:var(--bg-secondary);border-left:4px solid var(--primary);padding:1rem 1.25rem;border-radius:0 var(--radius) var(--radius) 0;margin-bottom:2rem;font-size:0.95rem}
.file-location{margin-bottom:1rem;font-size:0.85rem;padding:0.5rem 0.75rem;background:var(--bg-secondary);border:1px solid var(--border);border-radius:var(--radius);display:inline-flex;align-items:center;gap:0.4rem}
.location-path{color:var(--primary);text-decoration:none;font-family:'SF Mono',Consolas,monospace;font-size:0.8rem}
.location-path:hover{text-decoration:underline}
.open-folder-btn{margin-left:0.75rem;padding:0.2rem 0.6rem;background:var(--primary);color:#fff;border-radius:4px;font-size:0.7rem;font-weight:600;text-decoration:none;text-transform:uppercase;letter-spacing:0.03em}
.open-folder-btn:hover{opacity:0.85}
.item-card{background:var(--bg-secondary);border:1px solid var(--border);border-radius:var(--radius);padding:1.25rem;margin-bottom:1rem;box-shadow:var(--shadow);transition:box-shadow 0.2s}
.item-card:hover{box-shadow:var(--shadow-lg)}
.item-header{display:flex;align-items:center;gap:0.75rem;margin-bottom:0.5rem;flex-wrap:wrap}
.signature{font-size:0.9rem;font-weight:600;color:var(--accent);background:var(--bg-tertiary);padding:0.3rem 0.6rem;border-radius:4px;word-break:break-all}
.item-desc{color:var(--text-muted);font-size:0.9rem;margin-bottom:0.75rem}
.params-table{width:100%;border-collapse:collapse;font-size:0.85rem;margin:0.75rem 0}
.params-table th{text-align:left;padding:0.5rem;background:var(--bg-tertiary);font-weight:600;border-bottom:2px solid var(--border)}
.params-table td{padding:0.5rem;border-bottom:1px solid var(--border)}
.optional{font-size:0.7rem;background:var(--bg-tertiary);padding:0.1rem 0.4rem;border-radius:3px;color:var(--text-muted)}
.returns{font-size:0.85rem;margin-top:0.5rem}
.method{padding:0.5rem 0;border-bottom:1px solid var(--border)}
.method:last-child{border-bottom:none}
code{font-family:'SF Mono',Consolas,monospace;font-size:0.85em;background:var(--bg-tertiary);padding:0.15rem 0.4rem;border-radius:3px}
pre.mermaid{background:var(--bg-secondary);padding:1.5rem;border-radius:var(--radius);border:1px solid var(--border);overflow-x:auto}
.graph-container{overflow:auto;max-height:80vh;border:1px solid var(--border);border-radius:var(--radius);background:var(--bg-secondary);padding:1rem;position:relative}
.graph-container pre.mermaid{border:none;padding:0;background:transparent;transform-origin:top left;transition:transform 0.2s}
.graph-controls{display:flex;gap:0.5rem;margin-bottom:0.5rem}
.graph-controls button{padding:0.3rem 0.6rem;border:1px solid var(--border);border-radius:4px;background:var(--bg-secondary);cursor:pointer;font-size:0.9rem}
.graph-controls button:hover{background:var(--bg-tertiary)}
.graph-note{font-size:0.8rem;color:var(--text-muted);font-style:italic;margin-top:0.5rem}
pre.code-block{background:var(--bg-secondary);padding:1rem;border-radius:var(--radius);border:1px solid var(--border);font-size:0.85rem;overflow-x:auto}
.data-table{width:100%;border-collapse:collapse;font-size:0.85rem}
.data-table th,.data-table td{padding:0.75rem;text-align:left;border-bottom:1px solid var(--border)}
.data-table th{background:var(--bg-tertiary);font-weight:600}
.method-badge{padding:0.2rem 0.5rem;border-radius:4px;font-size:0.7rem;font-weight:700;color:#fff}
.method-get{background:#198754}.method-post{background:#0d6efd}.method-put{background:#fd7e14}.method-delete{background:#dc3545}.method-patch{background:#6f42c1}
.entry-list{list-style:none;padding:0}.entry-list li{padding:0.4rem 0}
@media(max-width:768px){.sidebar{transform:translateX(-100%);z-index:100}.sidebar.open{transform:translateX(0)}main{margin-left:0;padding:1.5rem}}
</style>
</head>
<body>
<div class="layout">
<aside class="sidebar">
<div class="sidebar-header"><h2>📄 DocAgent</h2><button class="theme-toggle" onclick="toggleTheme()">🌓</button></div>
<div class="search-box"><input type="text" placeholder="Search files..." id="search" oninput="filterNav(this.value)"></div>
<nav id="nav">${renderNav(navItems, rootPath)}</nav>
</aside>
<main>${content}</main>
</div>
<script src="https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js"></script>
<script>
// Storage is unavailable when the site is opened in a sandbox (e.g. from \`docagent ui\`).
function store(k,v){try{if(v===undefined)return localStorage.getItem(k);localStorage.setItem(k,v)}catch(e){return null}}
if(window.mermaid)mermaid.initialize({startOnLoad:true,securityLevel:'strict',theme:document.documentElement.dataset.theme==='dark'?'dark':'default'});
function toggleTheme(){const t=document.documentElement;t.dataset.theme=t.dataset.theme==='dark'?'light':'dark';store('theme',t.dataset.theme);if(window.mermaid)mermaid.initialize({securityLevel:'strict',theme:t.dataset.theme==='dark'?'dark':'default'})}
if(store('theme'))document.documentElement.dataset.theme=store('theme');
function filterNav(q){document.querySelectorAll('.nav-item').forEach(el=>{el.style.display=!q||el.textContent.toLowerCase().includes(q.toLowerCase())?'':'none'})}
var graphScale=1;
function zoomGraph(factor){
  const el=document.querySelector('#dep-graph .mermaid svg')||document.querySelector('#dep-graph .mermaid');
  if(!el)return;
  if(factor===0){graphScale=1;}else{graphScale*=factor;}
  graphScale=Math.max(0.3,Math.min(3,graphScale));
  el.style.transform='scale('+graphScale+')';
  el.style.transformOrigin='top left';
}
// Persist nav open/closed state across page loads
(function(){
  const KEY='docagent-nav-state';
  // First, close all details by default
  document.querySelectorAll('nav details').forEach(d=>{d.open=false;});
  // Highlight active page
  const current=decodeURIComponent(location.pathname.split('/').pop()||'index.html');
  document.querySelectorAll('.nav-item').forEach(el=>{
    const href=decodeURIComponent((el.getAttribute('href')||'').split('/').pop());
    if(href===current)el.classList.add('active');
  });
  // Auto-open parent details of active item
  const active=document.querySelector('.nav-item.active');
  if(active){let p=active.parentElement;while(p){if(p.tagName==='DETAILS')p.open=true;p=p.parentElement;}}
  // Restore saved state (overrides defaults)
  try{
    const saved=JSON.parse(localStorage.getItem(KEY)||'null');
    if(saved){
      document.querySelectorAll('nav details').forEach((d,i)=>{
        if(saved[i]!==undefined)d.open=saved[i];
      });
    }
  }catch(e){}
  // Save state on toggle
  document.querySelectorAll('nav details').forEach((d,i)=>{
    d.addEventListener('toggle',()=>{
      try{
        const state=JSON.parse(localStorage.getItem(KEY)||'{}');
        state[i]=d.open;
        localStorage.setItem(KEY,JSON.stringify(state));
      }catch(e){}
    });
  });
})();
</script>
</body>
</html>`;
}

function renderNav(items: NavItem[], rootPath: string): string {
  let html = "";
  for (const item of items) {
    if (item.children) {
      html += `<details open><summary class="nav-group-title">${esc(item.label)}</summary><ul class="nav-group">`;
      for (const child of item.children) {
        if (child.children) {
          html += `<li><details><summary class="nav-item">${esc(child.label)}</summary><ul class="nav-group">`;
          for (const gc of child.children) {
            html += `<li><a class="nav-item" href="${esc(rootPath + gc.href)}">${esc(gc.label)}</a></li>`;
          }
          html += `</ul></details></li>`;
        } else {
          html += `<li><a class="nav-item" href="${esc(rootPath + child.href)}">${esc(child.label)}</a></li>`;
        }
      }
      html += `</ul></details>`;
    } else {
      html += `<a class="nav-item" href="${esc(rootPath + item.href)}">${esc(item.label)}</a>`;
    }
  }
  return html;
}

/** A repo-relative path as a URL path: each segment percent-encoded, so names can't break out of href. */
export function urlPath(p: string): string {
  return p.split(/[\\/]+/).map(encodeURIComponent).join("/");
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function formatSummary(summary: string): string {
  const cleaned = stripMarkdown(summary);
  const paragraphs = cleaned.split(/\n\n+/).filter(Boolean);
  return paragraphs.map((p) => `<p>${esc(p.replace(/\n/g, " "))}</p>`).join("");
}

function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9]/g, "_").replace(/_+/g, "_");
}

// ─── Run Log Page ────────────────────────────────────────────────────────────

function renderRunLog(log: RunLog): string {
  const init = log.initialization;
  const conclusion = log.conclusion;

  let html = `<div class="hero"><h1>📋 Run Log</h1><p class="subtitle">Documentation generation execution record</p></div>`;

  // ─── Phase 1: Initialization ───────────────────────────────────────────
  html += `<section class="run-log-phase">`;
  html += `<h2><span class="phase-badge phase-init">1</span> Initialization</h2>`;
  html += `<div class="log-card">`;
  html += `<div class="log-meta">`;
  html += `<div class="meta-row"><span class="meta-label">Repository</span><span class="meta-value"><code>${escapeHtml(init.repoPath)}</code></span></div>`;
  html += `<div class="meta-row"><span class="meta-label">Output</span><span class="meta-value"><code>${escapeHtml(init.outputDir)}</code></span></div>`;
  html += `<div class="meta-row"><span class="meta-label">Files Discovered</span><span class="meta-value">${init.totalFiles} source files</span></div>`;
  html += `<div class="meta-row"><span class="meta-label">Formats</span><span class="meta-value">${init.formats.join(", ")}</span></div>`;

  if (init.config.llm) {
    const llm = init.config.llm as { provider: string; model: string; maxTokens: number };
    html += `<div class="meta-row"><span class="meta-label">LLM Provider</span><span class="meta-value">${llm.provider} (${llm.model})</span></div>`;
    html += `<div class="meta-row"><span class="meta-label">Max Tokens</span><span class="meta-value">${llm.maxTokens}</span></div>`;
  } else {
    html += `<div class="meta-row"><span class="meta-label">LLM Provider</span><span class="meta-value"><em>None configured (template fallback)</em></span></div>`;
  }

  html += `<div class="meta-row"><span class="meta-label">Concurrency</span><span class="meta-value">${init.config.concurrency}</span></div>`;
  html += `<div class="meta-row"><span class="meta-label">Started At</span><span class="meta-value">${formatTimestamp(log.startTime)}</span></div>`;
  html += `</div></div></section>`;

  // ─── Phase 2: Steps ────────────────────────────────────────────────────
  html += `<section class="run-log-phase">`;
  html += `<h2><span class="phase-badge phase-steps">2</span> Documentation Steps</h2>`;

  for (const step of log.steps) {
    const statusIcon = step.status === "complete" ? "✓" : step.status === "failed" ? "✗" : "…";
    const statusClass = step.status === "complete" ? "step-success" : step.status === "failed" ? "step-error" : "step-running";
    const durationStr = (step.endTime && step.startTime) ? formatDuration(new Date(step.endTime).getTime() - new Date(step.startTime).getTime()) : "";
    const fileCount = step.files.length > 0 ? ` (${step.files.length} files)` : "";

    html += `<details class="step-card ${statusClass}">`;
    html += `<summary class="step-header"><span class="step-icon">${statusIcon}</span>`;
    html += `<span class="step-title">Step ${step.number} · ${escapeHtml(step.name)}${fileCount}</span>`;
    if (durationStr) html += `<span class="step-duration">${durationStr}</span>`;
    html += `</summary>`;
    html += `<div class="step-body">`;

    // Show summary if available (for passes that don't have file-level detail)
    if (step.summary && Object.keys(step.summary).length > 0) {
      html += `<div class="step-summary">`;
      for (const [key, value] of Object.entries(step.summary)) {
        if (typeof value === "number" || typeof value === "string") {
          const label = key.replace(/([A-Z])/g, " $1").replace(/^./, (s) => s.toUpperCase());
          html += `<span class="summary-tag">${label}: <strong>${value}</strong></span>`;
        }
      }
      html += `</div>`;
    }

    if (step.files.length > 0) {
      html += `<div class="step-files">`;
      for (const file of step.files) {
        html += `<div class="file-entry">`;
        html += `<span class="file-name">${escapeHtml(file.path)}</span>`;
        html += `<span class="file-duration">${formatDuration(file.duration)}</span>`;
        if (file.methods.length > 0) {
          html += `<div class="file-methods">`;
          for (const method of file.methods) {
            const tokenStr = method.tokens > 0 ? ` · ${method.tokens} tokens` : "";
            html += `<span class="method-entry">${escapeHtml(method.name)}${tokenStr}</span>`;
          }
          html += `</div>`;
        }
        html += `</div>`;
      }
      html += `</div>`;
    } else if (!step.summary || Object.keys(step.summary).length === 0) {
      const statusMsg = step.status === "complete" ? "✓ Completed successfully" : step.status === "failed" ? "✗ Failed" : "In progress…";
      html += `<div class="step-status-msg">${statusMsg}</div>`;
    }
    html += `</div></details>`;
  }
  html += `</section>`;

  // ─── Phase 3: Conclusion ───────────────────────────────────────────────
  html += `<section class="run-log-phase">`;
  html += `<h2><span class="phase-badge phase-conclusion">3</span> Conclusion</h2>`;

  if (conclusion) {
    const statusIcon = conclusion.status === "completed" ? "✅" : conclusion.status === "completed-with-errors" ? "⚠️" : "❌";
    const statusText = conclusion.status === "completed" ? "Documentation generated successfully" : conclusion.status === "completed-with-errors" ? "Completed with errors" : "Failed";

    html += `<div class="conclusion-card">`;
    html += `<div class="conclusion-status">${statusIcon} ${statusText}</div>`;
    html += `<div class="conclusion-grid">`;
    html += `<div class="conclusion-stat"><span class="stat-value">${conclusion.filesDocumented}/${conclusion.totalFiles}</span><span class="stat-label">Files Documented</span></div>`;
    html += `<div class="conclusion-stat"><span class="stat-value">${conclusion.coverage}%</span><span class="stat-label">Coverage</span></div>`;
    html += `<div class="conclusion-stat"><span class="stat-value">${conclusion.duration}</span><span class="stat-label">Duration</span></div>`;
    html += `<div class="conclusion-stat"><span class="stat-value">${conclusion.errors}</span><span class="stat-label">Errors</span></div>`;
    if (conclusion.tokenUsage) {
      html += `<div class="conclusion-stat"><span class="stat-value">${conclusion.tokenUsage.total.toLocaleString()}</span><span class="stat-label">Tokens Used</span></div>`;
      html += `<div class="conclusion-stat"><span class="stat-value">${conclusion.tokenUsage.calls}</span><span class="stat-label">LLM Calls</span></div>`;
    }
    html += `</div>`;
    if (log.endTime) {
      html += `<div class="conclusion-time">Completed at ${formatTimestamp(log.endTime)}</div>`;
    }
    html += `</div>`;
  } else {
    html += `<div class="conclusion-card"><div class="conclusion-status">❌ Run did not complete</div></div>`;
  }
  html += `</section>`;

  // ─── Styles ────────────────────────────────────────────────────────────
  html += `<style>
.run-log-phase { margin: 2rem 0; }
.phase-badge { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 50%; color: #fff; font-weight: 700; font-size: 0.85rem; margin-right: 0.5rem; }
.phase-init { background: #0d6efd; }
.phase-steps { background: #6f42c1; }
.phase-conclusion { background: #198754; }
.log-card { background: var(--bg-secondary); border: 1px solid var(--border); border-radius: var(--radius); padding: 1.5rem; }
.log-meta { display: grid; gap: 0.5rem; }
.meta-row { display: flex; align-items: baseline; gap: 1rem; padding: 0.35rem 0; border-bottom: 1px solid var(--border); }
.meta-row:last-child { border-bottom: none; }
.meta-label { font-weight: 600; font-size: 0.85rem; min-width: 140px; color: var(--text-muted); }
.meta-value { font-size: 0.9rem; }
.step-card { background: var(--bg-secondary); border: 1px solid var(--border); border-radius: var(--radius); margin-bottom: 0.75rem; border-left: 4px solid var(--border); }
.step-card > summary { padding: 1rem 1.25rem; cursor: pointer; list-style: none; }
.step-card > summary::marker, .step-card > summary::-webkit-details-marker { display: none; }
.step-card[open] > summary { border-bottom: 1px solid var(--border); }
.step-body { padding: 0.75rem 1.25rem; }
.step-card.step-success { border-left-color: #198754; }
.step-card.step-error { border-left-color: #dc3545; }
.step-card.step-running { border-left-color: #fd7e14; }
.step-header { display: flex; align-items: center; gap: 0.75rem; }
.step-icon { font-size: 1.1rem; }
.step-success .step-icon { color: #198754; }
.step-error .step-icon { color: #dc3545; }
.step-title { font-weight: 600; flex: 1; }
.step-duration { font-size: 0.8rem; color: var(--text-muted); background: var(--bg-tertiary); padding: 0.2rem 0.5rem; border-radius: 4px; }
.step-files { margin-top: 0.75rem; padding-top: 0.75rem; border-top: 1px solid var(--border); }
.step-status-msg { font-size: 0.85rem; color: var(--text-muted); font-style: italic; padding-top: 0.25rem; }
.step-summary { margin-top: 0.5rem; display: flex; flex-wrap: wrap; gap: 0.5rem; }
.summary-tag { font-size: 0.8rem; background: var(--bg-tertiary); padding: 0.25rem 0.6rem; border-radius: 4px; color: var(--text-muted); }
.file-entry { padding: 0.3rem 0; display: flex; align-items: center; flex-wrap: wrap; gap: 0.5rem; }
.file-name { font-family: 'SF Mono', Consolas, monospace; font-size: 0.8rem; color: var(--primary); }
.file-duration { font-size: 0.75rem; color: var(--text-muted); }
.file-methods { width: 100%; padding-left: 1rem; display: flex; flex-wrap: wrap; gap: 0.3rem; margin-top: 0.2rem; }
.method-entry { font-size: 0.75rem; background: var(--bg-tertiary); padding: 0.15rem 0.5rem; border-radius: 3px; color: var(--text-muted); }
.conclusion-card { background: var(--bg-secondary); border: 1px solid var(--border); border-radius: var(--radius); padding: 1.5rem; }
.conclusion-status { font-size: 1.2rem; font-weight: 700; margin-bottom: 1.25rem; }
.conclusion-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 1rem; }
.conclusion-stat { text-align: center; padding: 0.75rem; background: var(--bg-tertiary); border-radius: var(--radius); }
.conclusion-stat .stat-value { display: block; font-size: 1.5rem; font-weight: 800; color: var(--primary); }
.conclusion-stat .stat-label { font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.03em; }
.conclusion-time { margin-top: 1rem; font-size: 0.85rem; color: var(--text-muted); }
</style>`;

  return html;
}

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "medium" });
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${minutes}m ${secs}s`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function stripMarkdown(text: string): string {
  return text
    .replace(/^#{1,6}\s+.*$/gm, "") // Remove headers
    .replace(/\*\*([^*]+)\*\*/g, "$1") // Bold → plain
    .replace(/\*([^*]+)\*/g, "$1") // Italic → plain
    .replace(/`([^`]+)`/g, "$1") // Inline code → plain
    .replace(/^[-*]\s+/gm, "• ") // Bullet points → unicode bullet
    .replace(/^\d+\.\s+/gm, "") // Numbered lists → plain
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") // Links → just text
    .replace(/^>\s*/gm, "") // Blockquotes → plain
    .replace(/\n{3,}/g, "\n\n") // Collapse multiple newlines
    .trim();
}
