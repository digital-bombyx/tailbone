// Расшифровка «массива строк» obfuscator.io.
// Идея: достаём из кода сам массив, функцию-расшифровщик и IIFE, который вращает массив,
// исполняем только их в изолированном vm и подставляем вместо вызовов расшифрованные строки.
// Работает и на уже «красивом» коде с JSX, где webcrack иногда падает.
import vm from 'node:vm';
import { parse } from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import * as t from '@babel/types';

const traverse = traverseMod.default ?? traverseMod;
const generate = generateMod.default ?? generateMod;

const parseCode = code => parse(code, {
  sourceType: 'unambiguous',
  plugins: ['jsx'],
  errorRecovery: true,
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
});

// функция, внутри которой лежит большой массив строковых литералов
function isArrayFn(fn) {
  let found = false;
  traverse(fn, {
    noScope: true,
    ArrayExpression(p) {
      const els = p.node.elements;
      if (els.length >= 5 && els.every(e => t.isStringLiteral(e))) { found = true; p.stop(); }
    },
  }, null, {});
  return found;
}

function calls(node, names) {
  let hit = false;
  traverse(node, {
    noScope: true,
    Identifier(p) { if (names.has(p.node.name)) { hit = true; p.stop(); } },
  }, null, {});
  return hit;
}

export function decodeStringArrays(code, { timeout = 10000 } = {}) {
  let ast;
  try { ast = parseCode(code); } catch (e) { return { code, decoded: 0, error: 'parse: ' + e.message }; }
  const body = ast.program.body;

  const arrayFns = new Set();
  for (const s of body) if (t.isFunctionDeclaration(s) && s.id && isArrayFn(t.file(t.program([s])))) arrayFns.add(s.id.name);
  if (!arrayFns.size) return { code, decoded: 0 };

  // расшифровщики: функции верхнего уровня, которые обращаются к функции-массиву
  const decoderFns = new Set();
  for (const s of body) {
    if (t.isFunctionDeclaration(s) && s.id && !arrayFns.has(s.id.name) && calls(t.file(t.program([s])), arrayFns)) decoderFns.add(s.id.name);
  }
  if (!decoderFns.size) return { code, decoded: 0 };

  // IIFE вращения: (function(arr, n){...})(arrayFn, 123456).
  // Бывает склеен через запятую с запуском всего приложения — берём только сам вызов.
  const isRotationCall = c => t.isCallExpression(c)
    && c.arguments.some(a => t.isIdentifier(a) && arrayFns.has(a.name))
    && c.arguments.some(a => t.isNumericLiteral(a) || t.isUnaryExpression(a));
  const rotationCalls = s => {
    if (!t.isExpressionStatement(s)) return [];
    const e = s.expression;
    const list = t.isSequenceExpression(e) ? e.expressions : [e];
    return list.map(x => t.isUnaryExpression(x) ? x.argument : x).filter(isRotationCall);
  };

  const pieces = [];
  for (const s of body) {
    if (t.isFunctionDeclaration(s) && s.id && (arrayFns.has(s.id.name) || decoderFns.has(s.id.name))) pieces.push(generate(s).code);
    else for (const c of rotationCalls(s)) pieces.push('(' + generate(c).code + ');');
  }
  const setup = pieces.join('\n');

  const ctx = vm.createContext({});
  try {
    vm.runInContext(setup, ctx, { timeout });
  } catch (e) {
    return { code, decoded: 0, error: 'vm: ' + e.message };
  }
  const decoders = [...decoderFns].map(n => ctx[n]).filter(f => typeof f === 'function');

  // все псевдонимы расшифровщика: const a = decoder; const b = a; ...
  const aliases = new Set(decoderFns);
  for (let changed = true; changed;) {
    changed = false;
    traverse(ast, {
      VariableDeclarator(p) {
        const { id, init } = p.node;
        if (t.isIdentifier(id) && t.isIdentifier(init) && aliases.has(init.name) && !aliases.has(id.name)) {
          aliases.add(id.name); changed = true;
        }
      },
    });
  }

  const literal = a => t.isNumericLiteral(a) ? a.value
    : t.isStringLiteral(a) ? a.value
    : t.isUnaryExpression(a, { operator: '-' }) && t.isNumericLiteral(a.argument) ? -a.argument.value
    : undefined;

  let decoded = 0;
  traverse(ast, {
    CallExpression(p) {
      const { callee, arguments: args } = p.node;
      if (!t.isIdentifier(callee) || !aliases.has(callee.name) || !args.length) return;
      const vals = args.map(literal);
      if (vals.some(v => v === undefined)) return;
      for (const f of decoders) {
        let s;
        try { s = f(...vals); } catch { continue; }
        if (typeof s === 'string') { p.replaceWith(t.stringLiteral(s)); decoded++; return; }
      }
    },
  });

  // obj["prop"] -> obj.prop там, где это валидный идентификатор
  traverse(ast, {
    MemberExpression(p) {
      const { property, computed } = p.node;
      if (computed && t.isStringLiteral(property) && t.isValidIdentifier(property.value)) {
        p.node.property = t.identifier(property.value);
        p.node.computed = false;
      }
    },
  });

  return { code: generate(ast, { jsescOption: { minimal: true } }).code, decoded, decoders: [...decoderFns] };
}
