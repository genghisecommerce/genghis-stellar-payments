import { horizonStreamRecord, SseParser } from './sse';

describe('SSE parser (Horizon stream framing)', () => {
  it('splits messages across chunks and joins data lines', () => {
    const p = new SseParser();
    expect(p.push('retry: 1000\nevent: open\ndata: "hello"\n\nid: 12')).toEqual([{ id: null, event: 'open', data: '"hello"' }]);
    expect(p.push('3\ndata: {"id":"123",\ndata: "paging_token":"123"}\r\n\r\n')).toEqual([{ id: '123', event: null, data: '{"id":"123",\n"paging_token":"123"}' }]);
  });
  it('a Horizon message is a record, hello and byebye are not', () => {
    expect(horizonStreamRecord({ id: null, event: 'open', data: '"hello"' })).toBeNull();
    expect(horizonStreamRecord({ id: null, event: null, data: '"byebye"' })).toBeNull();
    expect(horizonStreamRecord({ id: '1', event: null, data: 'not json' })).toBeNull();
    expect(horizonStreamRecord({ id: '1', event: null, data: '{"id":"1","paging_token":"1"}' })).toEqual({ id: '1', paging_token: '1' });
  });
});
