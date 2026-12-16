import { test } from 'node:test';
import assert from 'node:assert/strict';
import { embeddedIpv4 } from '../src/edge/cidr';
import { isPublicTarget } from '../src/edge/url';

test('isPublicTarget: private, loopback and metadata IPv4 in any spelling are refused', () => {
  for (const u of [
    'http://127.0.0.1/', 'http://10.0.0.1/', 'http://192.168.1.1/', 'http://172.16.0.1/', 'http://100.64.0.1/',
    'http://169.254.169.254/latest/meta-data/', 'http://2130706433/', 'http://0x7f.1/', 'http://127.1/',
    'http://localhost/', 'http://printer.local/',
  ]) assert.equal(isPublicTarget(u), false, u);
});

test('isPublicTarget: private IPv4 carried inside IPv6 is refused', () => {
  for (const u of [
    'http://[::1]/', 'http://[fc00::1]/', 'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://[::ffff:10.0.0.1]/', 'http://[::ffff:169.254.169.254]/',
    'http://[::ffff:a9fe:a9fe]/', 'http://[::127.0.0.1]/', 'http://[64:ff9b::a9fe:a9fe]/', 'http://[64:ff9b:1::a00:1]/',
    'http://[2002:7f00:1::]/', 'http://[2002:a9fe:a9fe::1]/', // 6to4
    'http://[2001:0:4136:e378:8000:63bf:80ff:fffe]/', // Teredo, client 127.0.0.1
  ]) assert.equal(isPublicTarget(u), false, u);
});

test('isPublicTarget: public names and addresses are allowed, also a public IPv4 inside IPv6', () => {
  for (const u of [
    'https://example.com/', 'https://93.184.215.14/', 'https://[2606:4700:4700::1111]/',
    'https://[::ffff:93.184.215.14]/', 'https://[64:ff9b::5db8:d70e]/', 'https://[2002:5db8:d70e::1]/',
  ]) assert.equal(isPublicTarget(u), true, u);
  for (const u of ['not a url', 'ftp://', 'http://intranet/']) assert.equal(isPublicTarget(u), false, u);
});

test('embeddedIpv4: finds the IPv4 address in each IPv6 form', () => {
  assert.equal(embeddedIpv4('::ffff:7f00:1'), '127.0.0.1');
  assert.equal(embeddedIpv4('64:ff9b::a9fe:a9fe'), '169.254.169.254');
  assert.equal(embeddedIpv4('2002:c0a8:101::'), '192.168.1.1');
  assert.equal(embeddedIpv4('2001:0:4136:e378:8000:63bf:3fff:fdd2'), '192.0.2.45');
  assert.equal(embeddedIpv4('2606:4700:4700::1111'), null);
  assert.equal(embeddedIpv4('10.0.0.1'), null);
});
