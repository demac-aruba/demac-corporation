// One worker per request. Only the requesting tab and the first live provider
// receive a paired port. No credentials pass through the worker.
'use strict';
let requester;
let consumed = false;
self.onconnect = ({ ports: [port] }) => {
  port.onmessage = ({ data }) => {
    if (consumed) return port.close();
    if (data === 'request' && !requester) {
      requester = port;
      port.postMessage('listening');
      return;
    }
    if (data === 'offer' && requester && requester !== port) {
      consumed = true;
      const { port1, port2 } = new MessageChannel();
      requester.postMessage('reply', [port1]);
      port.postMessage('send', [port2]);
      requester.close();
      requester = undefined;
    }
    port.close();
  };
};
