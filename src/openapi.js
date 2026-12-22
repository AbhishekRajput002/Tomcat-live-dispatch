const err = { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
const sec = [{ bearer: [] }];
const json = (schema) => ({ required: true, content: { 'application/json': { schema } } });
const ok = (description, schema) => ({ description, content: { 'application/json': { schema: schema ?? { type: 'object' } } } });
const idParam = (name = 'id') => ({ name, in: 'path', required: true, schema: { type: 'string' } });

export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description: 'Order dispatch and live tracking backend. All errors use `{ "error": { "code", "message", "details?", "request_id" } }`. Auth: `Authorization: Bearer <JWT>`.',
  },
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, details: {}, request_id: { type: 'string' } } } } },
      LatLng: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } } },
      Order: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }, total: { type: 'number' }, payment_status: { type: 'string' }, rider_id: { type: 'string', nullable: true }, eta: { type: 'object', nullable: true } } },
    },
  },
  paths: {
    '/api/auth/register': { post: { tags: ['Auth'], summary: 'Register customer / restaurant / rider', requestBody: json({ type: 'object', required: ['email', 'password', 'name', 'role'], properties: { email: { type: 'string' }, password: { type: 'string', minLength: 8 }, name: { type: 'string' }, role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] }, lat: { type: 'number' }, lng: { type: 'number' }, capacity: { type: 'integer' } } }), responses: { 201: ok('Created: {user, token}'), 400: err, 409: err } } },
    '/api/auth/login': { post: { tags: ['Auth'], summary: 'Login (any role incl. admin)', requestBody: json({ type: 'object', required: ['email', 'password'], properties: { email: { type: 'string' }, password: { type: 'string' } } }), responses: { 200: ok('{user, token}'), 401: err } } },
    '/api/orders': {
      post: {
        tags: ['Orders'], security: sec, summary: 'Place an order (idempotent)',
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' }, description: 'Same key + same body returns the original order. Same key + different body => 422.' }],
        requestBody: json({ type: 'object', required: ['restaurant_id'], properties: { restaurant_id: { type: 'string' }, items: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, qty: { type: 'integer', minimum: 1 }, price: { type: 'number', minimum: 0 } } } }, total: { type: 'number', description: 'Only when items omitted' }, delivery: { $ref: '#/components/schemas/LatLng' } } }),
        responses: { 201: ok('Order', { $ref: '#/components/schemas/Order' }), 400: err, 401: err, 404: err, 422: err },
      },
      get: { tags: ['Orders'], security: sec, summary: 'List my orders', responses: { 200: ok('{orders:[]}') } },
    },
    '/api/orders/{id}': { get: { tags: ['Orders'], security: sec, summary: 'Get order (with rider location, ETA, timeline)', parameters: [idParam()], responses: { 200: ok('Order', { $ref: '#/components/schemas/Order' }), 403: err, 404: err } } },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'], security: sec, summary: 'Change status (state machine)', parameters: [idParam()],
        description: 'PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED. CANCELLED allowed from PLACED/ACCEPTED/READY (customer only before READY). ACCEPTED requires payment. Illegal jumps return 409 ILLEGAL_TRANSITION.',
        requestBody: json({ type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }, reason: { type: 'string' } } }),
        responses: { 200: ok('Order', { $ref: '#/components/schemas/Order' }), 403: err, 404: err, 409: err },
      },
    },
    '/api/orders/{id}/track': { get: { tags: ['Tracking'], security: sec, summary: 'Server-Sent Events stream', description: 'Events: `snapshot` (on connect), `status`, `location` (lat,lng,ts,eta). Auth via Bearer header or `?token=` (EventSource cannot set headers). Heartbeat comment every 15s.', parameters: [idParam()], responses: { 200: { description: 'text/event-stream', content: { 'text/event-stream': { schema: { type: 'string' } } } } } } },
    '/api/riders/{id}/location': { post: { tags: ['Riders'], security: sec, summary: 'Location ping (every ~5s)', parameters: [idParam()], requestBody: json({ $ref: '#/components/schemas/LatLng' }), responses: { 200: ok('{ok:true}'), 403: err } } },
    '/api/riders/{id}': { get: { tags: ['Riders'], security: sec, summary: 'Rider state: online flag, last position, current load', parameters: [idParam()], responses: { 200: ok('Rider') } } },
    '/api/riders/{id}/offers': { get: { tags: ['Dispatch'], security: sec, summary: 'Pending (unexpired) offers', parameters: [idParam()], responses: { 200: ok('{offers:[{offer_id,order_id,...}]}') } } },
    '/api/riders/{id}/offers/{offerId}/accept': { post: { tags: ['Dispatch'], security: sec, summary: 'Accept an offer', description: '409 OFFER_EXPIRED when accepted after the 30s window; 409 CAPACITY_EXCEEDED when the rider is full; idempotent for an already-accepted offer.', parameters: [idParam(), idParam('offerId')], responses: { 200: ok('{offer_id,order_id,status,order}'), 403: err, 404: err, 409: err } } },
    '/api/riders/{id}/offers/{offerId}/decline': { post: { tags: ['Dispatch'], security: sec, summary: 'Decline an offer (re-dispatches immediately)', parameters: [idParam(), idParam('offerId')], responses: { 200: ok('{ok:true}') } } },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'], summary: 'Signed payment webhook',
        description: 'Header `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Forged/stale => 401. Duplicate event id => 200 {duplicate:true} with no side effects.',
        parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } }],
        requestBody: json({ type: 'object', required: ['id', 'type', 'data'], properties: { id: { type: 'string' }, type: { type: 'string', example: 'payment.succeeded' }, data: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'number' } } } } }),
        responses: { 200: ok('{received:true,duplicate:bool}'), 401: err, 404: err, 422: err },
      },
    },
    '/api/support/ask': { post: { tags: ['Support'], security: sec, summary: 'AI support: "where is my order?" / "why is it late?"', requestBody: json({ type: 'object', required: ['question'], properties: { question: { type: 'string' }, order_id: { type: 'string' } } }), responses: { 200: ok('{answer, order_id, status, delay_reason?, tool_calls[], grounded}') } } },
    '/api/ops/delays': { get: { tags: ['Support'], security: sec, summary: 'Ops: classify delay reasons across all active orders (admin)', responses: { 200: ok('{summary, orders[]}') } } },
    '/api/eval/actors': { post: { tags: ['Test hooks'], summary: 'Create test riders/restaurants/customers (only when EVAL_ENABLED=true)', requestBody: json({ type: 'object', properties: { riders: { type: 'integer' }, restaurants: { type: 'integer' }, customers: { type: 'integer' }, near: { $ref: '#/components/schemas/LatLng' }, rider_capacity: { type: 'integer' } } }), responses: { 200: ok('{riders,restaurants,customers}') } } },
    '/health': { get: { tags: ['Ops'], summary: 'Liveness', responses: { 200: ok('{ok:true}') } } },
  },
};

export const docsHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Tomato Live API</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="ui"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#ui'})</script></body></html>`;
