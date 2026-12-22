// Same-origin rendezvous only. Hand each live provider a direct, one-use port
// to the requesting tab. This worker never receives or retains any credentials.
'use strict';
const providers = new Set();
self.onconnect = ({ ports: [port] }) => {
  port.onmessage = ({ data }) => {
    if (data === 'ready') providers.add(port);
    if (data === 'leave') {
      providers.delete(port);
      port.close();
    }
    if (data !== 'request' || providers.has(port)) return;
    if (!providers.size) port.postMessage('empty');
    for (const provider of providers) {
      const { port1, port2 } = new MessageChannel();
      provider.postMessage('offer', [port1]);
      port.postMessage('reply', [port2]);
    }
    port.close();
  };
};
