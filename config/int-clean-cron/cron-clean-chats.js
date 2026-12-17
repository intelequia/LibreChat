#!/usr/bin/env node
const { spawn } = require('child_process');
const path = require('path');

const child = spawn(process.execPath, [path.join(__dirname, '..', 'clean-chats.js'), '-y'], {
  cwd: path.join(__dirname, '..', '..'),
  stdio: 'ignore',
});

child.once('error', () => {
  console.error('Intelewriter cleanup could not start');
  process.exitCode = 1;
});

child.once('exit', (code) => {
  if (code !== 0) {
    console.error('Intelewriter cleanup failed; check the daily audit');
    process.exitCode = code ?? 1;
  }
});
