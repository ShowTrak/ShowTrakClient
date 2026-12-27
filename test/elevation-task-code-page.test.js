// schtasks prints a task in the code page of the console, so the path of an account
// called José does not come back as it was put in.
const test = require('node:test');
const assert = require('node:assert/strict');
const { TaskXml, ParseTaskXml, TaskMatches } = require('../dist/Modules/Elevation/launcher');
const SID = 'S-1-5-21-1-2-3-1001';
const For = (Name) => ({
  File: `C:\\Users\\${Name}\\AppData\\Local\\ShowTrakClient\\ShowTrakClient.exe`,
  Args: ['--administrator-helper', `--rendezvous=C:\\Users\\${Name}\\note.json`],
});
// What a real Windows 11 (code page 850) did to each name.
const Printed = { José: 'Jos\ufffd', Jő: 'Jo', 展示: '??' };

for (const [Name, Garbled] of Object.entries(Printed)) {
  test(`the task of an account called ${Name} is still recognised`, () => {
    const Xml = TaskXml(SID, For(Name)).replaceAll(Name, Garbled);
    assert.equal(TaskMatches(ParseTaskXml(Xml), For(Name)), true);
  });
}

test('the task of another copy, account, level or a disabled one is not', () => {
  const Task = ParseTaskXml(TaskXml(SID, For('José')));
  assert.equal(TaskMatches(Task, For('Josè')), false);
  assert.equal(TaskMatches(Task, { ...For('José'), Args: ['--administrator-helper'] }), false);
  assert.equal(TaskMatches({ ...Task, RunLevel: 'LeastPrivilege' }, For('José')), false);
  assert.equal(TaskMatches({ ...Task, Enabled: false }, For('José')), false);
});
