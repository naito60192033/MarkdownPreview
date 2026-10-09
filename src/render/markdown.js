// src/render/markdown.js
//
// markdown-it の設定を1箇所にまとめる。DOM に依存しない純粋な ES モジュール。
//
// 既定で footnote / task-lists / attrs(既定の `{` `}`)を登録し、その後に
// 呼び出し側が渡す plugins([plugin, options] または plugin の配列)を登録する。
// 見出し id(slug)・TOC・アラート・蛍光ペン(markdown-it-mark)・マーカー付き
// テキスト枠(```mark。src/render/markbox.js)は別モジュール(担当外)が用意する
// プラグインをこの plugins 経由で後から差し込む想定で、ここはその「組み込み口」
// だけを用意する。
//
// data-line: 展開後テキスト上の 0 始まり行番号を、対象のブロックトークン
// (paragraph/heading/list_item/table/blockquote/fence/code_block/hr/html_block)
// に付与する。段落内の画像(`![]()`)にも、その画像がある行の番号を付ける
// (空行なしで画像を続けて書いた手順書でも位置がずれないように)。
// スクロール同期(src/scroll-sync.js)はこれを起点に行う。
//
// ```mermaid コードブロックは通常のコードとして色付けせず、元のソースを保持した
// プレースホルダ要素に変換する(実際の描画は iframe を持つ親ドキュメント側で行う。
// src/ui/preview.js を参照)。```mark コードブロック(src/render/markbox.js)も
// 同じ作法で、通常のコードとは別のレンダラに差し替える。
//
// 画像の src はここでは書き換えない(markdown の `![]()` も HTML の生 `<img src>`
// も相対パスのまま出力する)。相対パスを blob URL に差し替えるまでの間に素の
// パスへ無駄な読み込みが走らないようにする処理(data-src への退避)は、
// markdown-it の外側(HTML 出力にも同じ変換を使い回すため)src/ui/preview.js の
// render() が `<template>` 要素を使って一括で行う。
//
// breaks: true により、段落の中で 1 回だけ改行した箇所も `<br>` として出力する
// (MPE の breakOnSingleNewLine の既定と同じ挙動。設定項目は作らず常に有効)。
// 段落そのものを分けたいときは従来どおり空行を挟む。

import MarkdownIt from 'markdown-it';
import taskLists from 'markdown-it-task-lists';
import attrs from 'markdown-it-attrs';
import footnote from 'markdown-it-footnote';
import hljs from 'highlight.js/lib/common';

// token.map を持ち、data-line を付けたいブロックトークンの種別。
const DATA_LINE_TYPES = new Set([
  'paragraph_open',
  'heading_open',
  'list_item_open',
  'table_open',
  'blockquote_open',
  'fence',
  'code_block',
  'hr',
  'html_block',
]);

// hljs クラスを付けない(=自前のレンダラで描画する)フェンスの言語。
// mermaid は図として描画するプレースホルダ、mark はマーカー付きテキスト枠
// (src/render/markbox.js)で、どちらも色付け対象の通常のコードではないため。
const NO_HLJS_LANGS = new Set(['mermaid', 'mark']);

export function createMarkdown({ plugins = [] } = {}) {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    breaks: true,
    highlight: highlightCode,
  });

  md.use(footnote);
  md.use(taskLists);
  md.use(attrs); // 既定の区切り文字 '{' '}' をそのまま使う

  for (const entry of plugins) {
    const [plugin, options] = Array.isArray(entry) ? entry : [entry, undefined];
    md.use(plugin, options);
  }

  applyPostProcessing(md);
  applyMermaidFence(md);

  return md;
}

// highlight.js で言語が分かっているコードだけを色付けする。言語が無い/不明な場合は
// null を返して markdown-it 側の既定のエスケープに任せる(誤った言語推測をしない)。
function highlightCode(code, lang) {
  const language = (lang || '').trim().toLowerCase();
  if (!language || language === 'mermaid') return null;
  if (!hljs.getLanguage(language)) return null;
  try {
    return hljs.highlight(code, { language, ignoreIllegals: true }).value;
  } catch {
    return null;
  }
}

// data-line の付与と、コードフェンスへの 'hljs' クラス付与(mermaid を除く)。
function applyPostProcessing(md) {
  md.core.ruler.push('mdpreview_data_line', (state) => {
    for (const token of state.tokens) {
      if (DATA_LINE_TYPES.has(token.type) && token.map) {
        token.attrSet('data-line', String(token.map[0]));
      }
      if (token.type === 'inline' && token.map && token.children) {
        setImageDataLines(token);
      }
      if (token.type === 'fence') {
        const lang = (token.info || '').trim().split(/\s+/)[0]?.toLowerCase() || '';
        if (!NO_HLJS_LANGS.has(lang)) {
          token.attrJoin('class', 'hljs');
        }
      }
    }
  });
}

// 段落内の画像(`![]()`)にも、その画像がある行の data-line を付ける。
// 「- テキスト」の直後に空行なしで画像の行を続ける書き方では、画像の行は直前の
// 段落(リスト項目)の続きになり、ブロック単位の data-line だけでは段落の先頭にしか
// 目印がない。その間を行数で線形補間すると、縦に長い画像の途中でスクロール位置が
// ずれるため、画像 1 枚ずつを目印にする。行番号は段落の先頭行に、画像より前の
// 改行(softbreak / hardbreak)の数を足して求める。
function setImageDataLines(inlineToken) {
  let line = inlineToken.map[0];
  for (const child of inlineToken.children) {
    if (child.type === 'softbreak' || child.type === 'hardbreak') line++;
    else if (child.type === 'image') child.attrSet('data-line', String(line));
  }
}

// ```mermaid コードブロックを、元のソースを保持したプレースホルダ要素に変換する。
function applyMermaidFence(md) {
  const defaultFence =
    md.renderer.rules.fence || ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options, env));

  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const lang = (token.info || '').trim().split(/\s+/)[0]?.toLowerCase() || '';
    if (lang !== 'mermaid') {
      return defaultFence(tokens, idx, options, env, self);
    }
    token.attrJoin('class', 'mermaid-block');
    // 元のソースは非表示の子要素の textContent に保持する(HTML パーサに
    // エスケープを任せられるため、属性へ詰めるより引用符・改行の扱いが安全)。
    // ("<script>" 文字列はビルド時の二重エスケープ検査に引っかかるため使わない)
    const source = md.utils.escapeHtml(token.content);
    return (
      `<div${self.renderAttrs(token)}>` +
      `<div class="mermaid-source" hidden>${source}</div>` +
      `mermaid を描画中...</div>\n`
    );
  };
}
