import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToString } from "react-dom/server";
import { StaticRouter } from "react-router";
import { createServer } from "vite";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const distDirectory = path.join(projectRoot, "dist");

function escapeHtml(value) {
  return value.replace(/[&"<>]/g, (character) => {
    const entities = {
      "&": "&amp;",
      '"': "&quot;",
      "<": "&lt;",
      ">": "&gt;",
    };

    return entities[character];
  });
}

function setMeta(html, pattern, tag) {
  if (!pattern.test(html)) {
    throw new Error(`Could not find metadata matching ${pattern}`);
  }

  return html.replace(pattern, tag);
}

function updatePageMetadata(html, page, siteUrl) {
  const canonicalUrl = `${siteUrl}${page.pathname}`;
  const title = escapeHtml(page.title);
  const description = escapeHtml(page.description);

  html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${title}</title>`);
  html = setMeta(
    html,
    /<meta\s+name="description"[\s\S]*?\/>/,
    `<meta name="description" content="${description}" />`
  );
  html = setMeta(
    html,
    /<link\s+rel="canonical"[^>]*\/>/,
    `<link rel="canonical" href="${canonicalUrl}" />`
  );
  html = setMeta(
    html,
    /<meta\s+property="og:url"[^>]*\/>/,
    `<meta property="og:url" content="${canonicalUrl}" />`
  );
  html = setMeta(
    html,
    /<meta\s+property="og:title"[^>]*\/>/,
    `<meta property="og:title" content="${title}" />`
  );
  html = setMeta(
    html,
    /<meta\s+property="og:description"[\s\S]*?\/>/,
    `<meta property="og:description" content="${description}" />`
  );

  return html;
}

const server = await createServer({
  configFile: path.join(projectRoot, "vite.config.js"),
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "error",
});

try {
  const [{ default: App }, seo, template, manifestContents] = await Promise.all([
    server.ssrLoadModule("/src/App.jsx"),
    server.ssrLoadModule("/src/seo.js"),
    readFile(path.join(distDirectory, "index.html"), "utf8"),
    readFile(path.join(distDirectory, ".vite", "manifest.json"), "utf8"),
  ]);
  const pages = Object.entries(seo.pageMetadata).map(([pathname, metadata]) => ({
    pathname,
    ...metadata,
  }));
  const manifest = JSON.parse(manifestContents);
  const assetsByName = new Map();

  for (const asset of Object.values(manifest)) {
    if (!asset.src) {
      continue;
    }

    const name = path.basename(asset.src);
    if (assetsByName.has(name)) {
      throw new Error(`Asset filename is not unique: ${name}`);
    }

    assetsByName.set(name, `/${asset.file}`);
  }

  function resolveAssetUrls(markup) {
    return markup.replace(
      /\b(src|href)="([^"]+)"/g,
      (attribute, name, value) => {
        let filename;
        try {
          filename = path.basename(
            decodeURIComponent(new URL(value, seo.siteUrl).pathname)
          );
        } catch {
          return attribute;
        }

        const emittedPath = assetsByName.get(filename);
        return emittedPath ? `${name}="${emittedPath}"` : attribute;
      }
    );
  }

  for (const page of pages) {
    const renderedPage = renderToString(
      React.createElement(
        StaticRouter,
        { location: page.pathname },
        React.createElement(App)
      )
    );
    const resourceHints = [];
    const rootContent = resolveAssetUrls(renderedPage).replace(
      /<link\b(?=[^>]*\brel="preload")[^>]*\/>/g,
      (hint) => {
        resourceHints.push(hint);
        return "";
      }
    );
    let html = template.replace("</head>", `${resourceHints.join("")}</head>`);
    html = html.replace(
      '<div id="root"></div>',
      `<div id="root">${rootContent}</div>`
    );

    if (!html.includes(rootContent)) {
      throw new Error(`Could not inject prerendered content for ${page.pathname}`);
    }

    html = updatePageMetadata(html, page, seo.siteUrl);

    const outputDirectory =
      page.pathname === "/"
        ? distDirectory
        : path.join(distDirectory, page.pathname.slice(1));
    await mkdir(outputDirectory, { recursive: true });
    await writeFile(path.join(outputDirectory, "index.html"), html);
    console.log(`Prerendered ${page.pathname}`);
  }
} finally {
  await server.close();
}
