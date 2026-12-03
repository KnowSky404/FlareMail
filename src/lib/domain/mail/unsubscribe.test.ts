import { expect, test } from 'bun:test';
import { getUnsubscribeUrl } from './unsubscribe';

const header = (value: string) => ({ name: 'list-unsubscribe', value });

test('uses a single HTTPS URL and preserves the subscription token', () => {
  expect(getUnsubscribeUrl([header('<mailto:remove@example.test>,\t<https://list.example.test/opt-out?token=a%2Bb,c>')]))
    .toBe('https://list.example.test/opt-out?token=a%2Bb,c');
});

test.each([
  '<javascript:alert(1)>', '<http://list.example.test/>', '<https://127.1/>', '<https://[::1]/>',
  '<https://admin.internal/>', '<https://localhost/>', '<https://app.home.arpa/>',
  '<https://user@list.example.test/>', '<https://list.example.test:8443/>', '<https://list.example.test/#token>',
  '<https://list.example.test/>, <https://other.example.test/>', 'https://list.example.test/',
  '<https://list.example.test/remove\tme>', '<https://list.example.test/> malformed'
])('does not offer an unsafe or ambiguous target: %s', (value) => {
  expect(getUnsubscribeUrl([header(value)])).toBeNull();
});

test('rejects duplicate List-Unsubscribe fields', () => {
  const field = header('<https://list.example.test/>');
  expect(getUnsubscribeUrl([field, field])).toBeNull();
});
