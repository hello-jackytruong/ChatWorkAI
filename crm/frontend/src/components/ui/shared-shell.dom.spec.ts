// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { expect, it } from 'vitest';
import PilotPageHeader from './PilotPageHeader.vue';

it('gives a page its heading and exposes contextual information and actions', () => {
  const header = mount(PilotPageHeader, {
    props: { title: 'Khách hàng' },
    slots: { meta: '7 khách', actions: '<button>Thêm khách</button>' },
  });
  expect(header.get('h1').text()).toBe('Khách hàng');
  expect(header.get('button').text()).toBe('Thêm khách');
  expect(header.text()).toContain('7 khách');
});
