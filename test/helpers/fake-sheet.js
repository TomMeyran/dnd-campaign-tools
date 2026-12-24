'use strict';
// A stand-in for the character sheet's page, for functions that read or write its fields.
// On the real page every sheet field is an <input data-cs="name">; here each one is an
// entry of `fields`. Hand `globals()` to load() and the real code reads and writes them:
//
//     const sheet = fakeSheet({ hpCurrent: 10, hpMax: 40 });
//     const { setCsField } = load('npcs/npc_tool.html', ['setCsField'], sheet.globals());
//     setCsField('hpCurrent', 40);      // sheet.fields.hpCurrent is now 40, sheet.changed is ['hpCurrent']
function fakeSheet(fields = {}) {
  const changed = [];                       // every field the code announced as edited, in order
  const elements = {};
  const element = key => elements[key] || (elements[key] = {
    get value() { return fields[key] == null ? '' : String(fields[key]); },
    set value(v) { fields[key] = v; },
    dispatchEvent() { changed.push(key); return true; },
  });
  const document = {
    // only the one selector shape the sheet uses for its fields; anything else is "not on the page"
    querySelector(selector) {
      const m = /^\[data-cs="([^"]+)"\]$/.exec(selector);
      return m ? element(m[1]) : null;
    },
  };
  class Event { constructor(type) { this.type = type; } }
  return { fields, changed, globals: extra => Object.assign({ document, Event }, extra) };
}

module.exports = { fakeSheet };
