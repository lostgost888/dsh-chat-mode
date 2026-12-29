import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const title = client.indexOf("'后台整理使用的模型'")
const group = client.lastIndexOf("role: 'radiogroup'", title)
const end = client.indexOf("'额外放行工具名（可选，默认空白锁死）'", title)
const route = client.slice(group, end)

// Source contracts only; interaction tests cover the rendered labels, cascade and save behavior.
test('route choices expose a named native radio group and edit only the policy draft', () => {
  assert.ok(group >= 0 && title > group && end > title, 'find the route group in settings')
  assert.match(route, /'aria-labelledby': routeGroupId/)
  assert.match(route, /'aria-describedby': routeGroupId \+ '-help'/)
  assert.match(route, /\{ id: routeGroupId \}, '后台整理使用的模型'/)
  assert.match(route, /\{ id: routeGroupId \+ '-help' \}/)
  assert.match(route, /\['self', '跟随该家族模型'\]/)
  assert.match(route, /\['fixed', '指定固定模型'\]/)
  assert.match(route, /h\('label',[\s\S]*?h\('input', \{[^}]*type: 'radio'[^}]*name: routeGroupId[^}]*checked: routeMode === option\[0\]/)
  assert.match(route, /updatePolicyField\('consolidatorRouteMode', setRouteMode,/)
  assert.doesNotMatch(route, /\b(?:callApi|savePolicy(?:AndTools)?)\s*\(/)
})

test('fixed mode uses labelled native selects with catalog-backed options and no implicit pick', () => {
  const fixed = route.slice(route.indexOf("routeMode === 'fixed'"))
  assert.match(fixed, /routeMode === 'fixed'\s*\?/)
  assert.equal([...fixed.matchAll(/h\('select'\s*,/g)].length, 2)
  assert.match(fixed, /h\('label', \{[^}]*\},\s*h\('span', null, '通道[^']*'\),\s*h\('select', \{[^}]*\bvalue: fixedProvider\b/)
  assert.match(fixed, /h\('label', \{[^}]*\},\s*h\('span', null, '模型[^']*'\),\s*h\('select', \{[^}]*\bvalue: fixedModel\b/)
  assert.doesNotMatch(fixed, /\btype:\s*'text'/)
  assert.match(client, /callApi\(\{\s*op: 'model_catalog'\s*\}\)/)
  assert.match(client, /providerGroups\s*=.*\bcatalog\.groups\b/)
  assert.match(client, /providerGroups\.find\([^\n]*=== fixedProvider/)
  assert.match(client, /modelOptions\s*=.*\bchosenGroup\.models\b/)
  assert.match(client, /h\('option', \{[^}]*\bvalue: '',\s*disabled: true[^}]*\},\s*placeholder\)/)
  assert.match(fixed, /catalogOptions\(providerGroups, fixedProvider,/)
  assert.match(fixed, /catalogOptions\(modelOptions, fixedModel,/)
  assert.match(fixed, /updatePolicyField\('consolidatorProvider', setFixedProvider, provider\)\s*updatePolicyField\('consolidatorModel', setFixedModel, ''\)/)
  assert.match(fixed, /updatePolicyField\('consolidatorModel', setFixedModel, e\.target\.value\)/)
})
