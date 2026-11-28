// Script templates gallery — the exact Proxyman template set (titles,
// summaries and script bodies, extracted from the app's template data).
// Hook bodies are wrapped in the Proxyman signature onRequest/onResponse/
// onWebsocket, which the engine's alias layer runs natively.
export interface ScriptTemplate {
  title: string
  summary: string
  code: string
}

export const SCRIPT_TEMPLATES: ScriptTemplate[] = [
  {
    title: "Modify Headers",
    summary: "Add, update, or remove headers of the request and the response.",
    code: "/// Modify Headers\n/// Add, update, or remove headers of the request and the response\n\n// Header names keep the case they were sent with, e.g. lowercase on HTTP/2, so compare them without case\nfunction deleteHeader(headers, name) {\n    for (var key in headers) {\n        if (key.toLowerCase() === name.toLowerCase()) {\n            delete headers[key];\n        }\n    }\n}\n\nasync function onRequest(context, url, request) {\n// Add or update a header\nrequest.headers[\"X-Proxyman\"] = \"Hello from Proxyman\";\n// request.headers[\"Authorization\"] = \"Bearer YOUR_TOKEN\";\n\n// Remove a header\ndeleteHeader(request.headers, \"X-Remove-Me\");\n}\n\nasync function onResponse(context, url, request, response) {\n// Add or update a header\nresponse.headers[\"Cache-Control\"] = \"no-store\";\n\n// Remove a header\ndeleteHeader(response.headers, \"X-Powered-By\");\n}",
  },
  {
    title: "Block Requests by Regex",
    summary: "Drop requests whose URL matches a regex, like the Block List tool.",
    code: "/// Block Requests by Regex\n/// Drop the connection of requests whose URL matches the regex, like the Block List tool\n/// The Matching Rule picks the host, e.g. https://api.example.com/*, and the regex picks which of its requests to block\n\nconst BLOCKED_URL_REGEX = /\\/(ads|analytics|tracking)\\//i;\n\nasync function onRequest(context, url, request) {\nif (BLOCKED_URL_REGEX.test(url)) {\n    console.log(\"Blocked: \" + url);\n\n    // Drop the connection and stop without returning the request\n    abort();\n    return;\n}\n}",
  },
  {
    title: "Modify JSON Response Body",
    summary: "Change fields of a JSON response before it reaches the client.",
    code: "/// Modify JSON Response Body\n/// Add, change, or remove fields of a JSON response before it reaches the client\n\nasync function onResponse(context, url, request, response) {\n// Only change a JSON object. Skip other bodies, e.g. HTML, images, or a JSON array.\n// Header names keep the case they were sent with, e.g. Content-type, so find it without case\nvar contentTypeName = Object.keys(response.headers).find((name) => name.toLowerCase() === \"content-type\");\nvar contentType = String(response.headers[contentTypeName] || \"\");\nvar body = response.body;\nif (contentType.includes(\"json\") && body && typeof body === \"object\" && !Array.isArray(body)) {\n    // Add or update fields\n    body[\"name\"] = \"Proxyman\";\n    body[\"isPremium\"] = true;\n\n    // Remove a field\n    delete body[\"ads\"];\n\n    // Set it back\n    response.body = body;\n}\n}",
  },
  {
    title: "Mock JSON Response",
    summary: "Return a JSON response without calling the server, e.g. for an API that isn't ready yet.",
    code: "/// Mock JSON Response\n/// Return a JSON response without calling the server, e.g. for an API that isn't ready yet\n/// Turn on \"Run as Mock API\", so the request never reaches the server\n\nasync function onResponse(context, url, request, response) {\nresponse.statusCode = 200;\nresponse.headers[\"Content-Type\"] = \"application/json\";\n\n// The JSON body. Use an array for a list, e.g. [{ \"id\": 1 }, { \"id\": 2 }]\nresponse.body = {\n    \"id\": 1,\n    \"name\": \"Proxyman\",\n    \"isPremium\": true,\n    \"tags\": [\"debugging\", \"proxy\"]\n};\n}",
  },
  {
    title: "Modify JSON Request Body",
    summary: "Change fields of a JSON request body before it reaches the server.",
    code: "/// Modify JSON Request Body\n/// Add, change, or remove fields of a JSON request body before it reaches the server\n\nasync function onRequest(context, url, request) {\n// Only change a JSON object. Skip other bodies, e.g. forms, files, or a GET request without a body.\n// Header names keep the case they were sent with, e.g. Content-type, so find it without case\nvar contentTypeName = Object.keys(request.headers).find((name) => name.toLowerCase() === \"content-type\");\nvar contentType = String(request.headers[contentTypeName] || \"\");\nvar body = request.body;\nif (contentType.includes(\"json\") && body && typeof body === \"object\" && !Array.isArray(body)) {\n    // Add or update fields\n    body[\"name\"] = \"Proxyman\";\n    body[\"platform\"] = \"desktop\";\n\n    // Remove a field\n    delete body[\"debug\"];\n\n    // Set it back\n    request.body = body;\n}\n}",
  },
  {
    title: "Modify Query Parameters",
    summary: "Add, update, or remove query parameters of the request URL.",
    code: "/// Modify Query Parameters\n/// Add, update, or remove query parameters of the URL before the request reaches the server\n\nasync function onRequest(context, url, request) {\n// Send the values as they are. The other values are still URL-encoded, e.g. hello%20world,\n// and would be encoded twice\nrequest.isURLEncoding = false;\n\n// Add or update a query parameter, e.g. ?page=1 -> ?page=1&platform=desktop\n// Encode a value with spaces or symbols, e.g. encodeURIComponent(\"hello world\")\nrequest.queries[\"platform\"] = \"desktop\";\n\n// Remove a query parameter\ndelete request.queries[\"utm_source\"];\n}",
  },
  {
    title: "Modify Form Body",
    summary: "Add, change, or remove fields of a URL-encoded form, e.g. a sign-in form.",
    code: "/// Modify Form Body\n/// Add, change, or remove fields of a URL-encoded form, e.g. a sign-in form, before it reaches the server\n\nasync function onRequest(context, url, request) {\n// Only change a URL-encoded form. Skip other bodies, e.g. JSON, multipart, or a GET request without a body.\n// Header names keep the case they were sent with, e.g. Content-type, so find it without case\nvar contentTypeName = Object.keys(request.headers).find((name) => name.toLowerCase() === \"content-type\");\nvar contentType = String(request.headers[contentTypeName] || \"\");\nvar form = request.body;\nif (contentType.includes(\"application/x-www-form-urlencoded\") && form && typeof form === \"object\") {\n    // Add or update fields. The other fields keep their order\n    form[\"username\"] = \"proxyman\";\n    form[\"platform\"] = \"desktop\";\n\n    // Remove a field\n    delete form[\"debug\"];\n\n    // Set it back\n    request.body = form;\n}\n}",
  },
  {
    title: "Simulate Server Error",
    summary: "Return a 500 error with a JSON body to test how your app handles it.",
    code: "/// Simulate Server Error\n/// Return an error status code with a JSON body to test how the app handles failures\n/// Turn on \"Run as Mock API\", so the request never reaches the server\n\nasync function onResponse(context, url, request, response) {\n// Use any status code, e.g. 400, 401, 403, 404, 500, or 503\nresponse.statusCode = 500;\n\n// Replace the body with a JSON error\nresponse.headers[\"Content-Type\"] = \"application/json\";\nresponse.body = {\n    \"error\": \"Internal Server Error\",\n    \"message\": \"This error is simulated by Proxyman\"\n};\n}",
  },
  {
    title: "Change Status Code",
    summary: "Change the status code of the server's response and keep its body, e.g. to test a 401.",
    code: "/// Change Status Code\n/// Change the status code of the server's response and keep its headers and body\n/// e.g. 401 to test the sign-in flow, or 429 to test rate limiting\n\nasync function onResponse(context, url, request, response) {\n// Only change successful responses. Remove the check to change every response\nif (response.statusCode === 200) {\n    response.statusCode = 401;\n}\n}",
  },
  {
    title: "Map Local File",
    summary: "Serve a local file as the response body, like the Map Local tool.",
    code: "/// Map Local File\n/// Use the content of a local file as the response body, like the Map Local tool\n/// Turn on \"Run as Mock API\", so the request never reaches the server\n\nasync function onResponse(context, url, request, response) {\n// Keep the response as it is if the file is missing\nvar filePath = \"~/Desktop/response.json\";\nif (isFileExists(filePath)) {\n    // Set the Content-Type of the file, e.g. application/json, text/html, or image/png\n    response.headers[\"Content-Type\"] = \"application/json\";\n\n    // Use the file as the body\n    response.bodyFilePath = filePath;\n} else {\n    console.log(\"Map Local File: \" + filePath + \" doesn't exist\");\n}\n}",
  },
  {
    title: "Redirect to Another Host",
    summary: "Send requests to localhost or another server, like the Map Remote tool.",
    code: "/// Redirect to Another Host\n/// Send the request to another server, e.g. from production to localhost, like the Map Remote tool\n\nasync function onRequest(context, url, request) {\n// e.g. https://api.example.com/v1/users -> http://localhost:3000/v1/users\nrequest.scheme = \"http\";\nrequest.host = \"localhost\";\nrequest.port = 3000;\n\n// Change the path if needed. It has no leading slash, e.g. v1/users -> v2/users\n// request.path = request.path.replace(/(^|\\/)v1\\//, \"$1v2/\");\n}",
  },
  {
    title: "Rewrite URL Path",
    summary: "Change the path of the request, e.g. from /v1/ to /v2/, on the same server.",
    code: "/// Rewrite URL Path\n/// Change the path of the request on the same server, like the Map Remote tool\n/// The query parameters stay as they are\n\nasync function onRequest(context, url, request) {\n// The path has no leading slash, e.g. v1/users for https://api.example.com/v1/users\n// Change a part of the path, e.g. v1/users -> v2/users or api/v1/users -> api/v2/users\n// The regex matches whole parts only, so dev1/users stays as it is\nrequest.path = request.path.replace(/(^|\\/)v1\\//, \"$1v2/\");\n\n// Or use a regex, e.g. /users/123/profile -> /users/123/details\nrequest.path = request.path.replace(/^users\\/(\\d+)\\/profile$/, \"users/$1/details\");\n}",
  },
  {
    title: "Modify GraphQL Response",
    summary: "Change the response of one GraphQL query or mutation, picked by its operation name.",
    code: "/// Modify GraphQL Response\n/// Change the JSON response of one GraphQL query or mutation, picked by its operation name\n/// GraphQL operations share one URL, e.g. https://api.example.com/graphql, so the Matching Rule can't tell them apart\n\nconst OPERATION_NAME = \"GetUser\";\n\n// The operation name of the request, from \"operationName\" or from the query, e.g. \"query GetUser { ... }\"\nfunction operationName(request) {\n    var body = request.body;\n    if (!body || typeof body !== \"object\") {\n        return null;\n    }\n    if (body[\"operationName\"]) {\n        return body[\"operationName\"];\n    }\n    var match = /^\\s*(?:query|mutation|subscription)\\s+(\\w+)/.exec(String(body[\"query\"] || \"\"));\n    return match ? match[1] : null;\n}\n\nasync function onResponse(context, url, request, response) {\n// Skip other operations, and responses without GraphQL data\nvar body = response.body;\nif (operationName(request) === OPERATION_NAME && body && typeof body === \"object\" && body[\"data\"]) {\n    // Change the data of the operation\n    body[\"data\"][\"user\"] = {\n        \"id\": \"1\",\n        \"name\": \"Proxyman\"\n    };\n\n    // Set it back\n    response.body = body;\n}\n}",
  },
  {
    title: "Reuse Auth Token",
    summary: "Save the token from the sign-in response, then add it to the next requests.",
    code: "/// Reuse Auth Token\n/// Save the token from the sign-in response, then add it to the next requests, e.g. ones sent from curl or Postman\n/// The Matching Rule must cover the sign-in URL and the other requests, e.g. https://api.example.com/*\n\n// The path of the sign-in request, without its leading slash, e.g. v1/login for https://api.example.com/v1/login\nconst SIGN_IN_PATH = \"v1/login\";\n\n// Header names keep the case they were sent with, e.g. lowercase on HTTP/2, so replace the header in any case\nfunction setHeader(headers, name, value) {\n    for (var key in headers) {\n        if (key.toLowerCase() === name.toLowerCase()) {\n            delete headers[key];\n        }\n    }\n    headers[name] = value;\n}\n\nasync function onRequest(context, url, request) {\n// Add the saved token to the other requests\nif (sharedState.authToken && request.path !== SIGN_IN_PATH) {\n    setHeader(request.headers, \"Authorization\", \"Bearer \" + sharedState.authToken);\n}\n}\n\nasync function onResponse(context, url, request, response) {\n// Save the token of the sign-in response, e.g. { \"access_token\": \"...\" }\n// Every script sees sharedState, until Proxyman quits or you click More -> Reset Shared State\nvar body = response.body;\nif (request.path === SIGN_IN_PATH && body && typeof body === \"object\" && body[\"access_token\"]) {\n    sharedState.authToken = body[\"access_token\"];\n    console.log(\"Saved the auth token\");\n}\n}",
  },
  {
    title: "Decode JWT",
    summary: "Decode the JWT of the Authorization header, and mark requests with an expired token.",
    code: "/// Decode JWT\n/// Decode the JWT of the Authorization header, print its claims, and mark the requests with an expired token\n/// It doesn't verify the signature\n\nconst { jwtDecode } = require(\"@addons/JWTDecode.js\");\n\nasync function onRequest(context, url, request) {\n// e.g. Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...\nvar authorization = String(request.headers[\"Authorization\"] || request.headers[\"authorization\"] || \"\");\nvar token = authorization.replace(/^Bearer\\s+/i, \"\");\n\n// Skip other tokens. A JWT has 3 parts: header.payload.signature\nvar jwt = token.split(\".\").length === 3 ? jwtDecode(token) : null;\nif (jwt) {\n    // Print the claims, e.g. sub, email, and exp, to the console\n    console.log(jwt.payload);\n\n    // Show when the token expires in the main table. exp is in seconds since 1970\n    var exp = jwt.payload[\"exp\"];\n    var expiry = new Date(Number(exp) * 1000);\n    if (exp === undefined || exp === null) {\n        request.comment = \"JWT without expiry\";\n    } else if (isNaN(expiry.getTime())) {\n        request.comment = \"JWT with an invalid expiry: \" + exp;\n    } else if (expiry.getTime() < Date.now()) {\n        request.color = \"red\";\n        request.comment = \"Expired JWT\";\n    } else {\n        request.comment = \"JWT expires \" + expiry.toISOString();\n    }\n}\n}",
  },
  {
    title: "Bypass CORS",
    summary: "Add CORS headers so the browser accepts the response from any origin.",
    code: "/// Bypass CORS\n/// Add CORS headers to the response, so the browser accepts it from any origin\n\nasync function onResponse(context, url, request, response) {\n// Allow the origin of the page. Unlike \"*\", it also works with cookies\nvar origin = request.headers[\"Origin\"] || request.headers[\"origin\"] || \"*\";\nvar requestedHeaders = request.headers[\"Access-Control-Request-Headers\"] || request.headers[\"access-control-request-headers\"] || \"*\";\n\nresponse.headers[\"Access-Control-Allow-Origin\"] = origin;\nresponse.headers[\"Access-Control-Allow-Credentials\"] = \"true\";\nresponse.headers[\"Access-Control-Allow-Methods\"] = \"GET, POST, PUT, PATCH, DELETE, OPTIONS\";\nresponse.headers[\"Access-Control-Allow-Headers\"] = requestedHeaders;\n\n// Make the preflight request succeed\nif (request.method === \"OPTIONS\") {\n    response.statusCode = 200;\n}\n}",
  },
  {
    title: "Highlight & Comment",
    summary: "Color the matching flows and add a comment, so they stand out in the main table.",
    code: "/// Highlight & Comment\n/// Color the matching flows in the main table and add a comment, so they stand out\n\nasync function onResponse(context, url, request, response) {\n// Colors: red, orange, yellow, green, teal, blue, indigo, purple, pink, brown, or gray\nresponse.color = response.statusCode >= 400 ? \"red\" : \"green\";\n\n// The comment shows with the flow in the main table\nresponse.comment = \"Status \" + response.statusCode + \" from \" + request.host;\n}",
  },
  {
    title: "Log Request & Response",
    summary: "Print the matching requests and responses to the console, to debug them.",
    code: "/// Log Request & Response\n/// Print the matching requests and responses to the Console Log next to the editor, to debug them\n\nasync function onRequest(context, url, request) {\nconsole.log(\"Request: \" + request.method + \" \" + url);\nconsole.log(request.headers);\n\n// Print the size of a binary body, e.g. a file upload, instead of each of its bytes\nconsole.log(Buffer.isBuffer(request.body) ? \"Binary body: \" + request.body.length + \" bytes\" : request.body);\n}\n\nasync function onResponse(context, url, request, response) {\nconsole.log(\"Response: \" + response.statusCode + \" \" + url);\nconsole.log(response.headers);\n\n// Print the size of a binary body, e.g. an image, instead of each of its bytes\nconsole.log(Buffer.isBuffer(response.body) ? \"Binary body: \" + response.body.length + \" bytes\" : response.body);\n}",
  },
  {
    title: "Save Response to File",
    summary: "Save the body of each matching response to a file, e.g. to collect API samples.",
    code: "/// Save Response to File\n/// Save the body of each matching response to a file, e.g. to collect API samples or compare them later\n\nconst FOLDER = \"~/Desktop/Proxyman Responses\";\n\nasync function onResponse(context, url, request, response) {\n// Skip responses without a body, e.g. 204 No Content\nif (response.body !== null && response.body !== undefined && response.body !== \"\") {\n    // One file per response. The time keeps the names unique when Proxyman restarts and the flow IDs start from 1 again\n    // Change the extension to match the body, e.g. .html or .png\n    var filePath = FOLDER + \"/response-\" + Date.now() + \"-\" + context.flow.id + \".json\";\n    writeToFile(response.body, filePath);\n\n    // Or add every body to one file\n    // writeToFile(response.body, FOLDER + \"/all-responses.txt\", { appendFile: true });\n}\n}",
  },
  {
    title: "Report Errors to a Webhook",
    summary: "Send failed requests to a webhook, e.g. Slack, with an HTTP request from the script.",
    code: "/// Report Errors to a Webhook\n/// Send the failed requests to a webhook, e.g. a Slack Incoming Webhook, with axios\n\nconst WEBHOOK_URL = \"https://hooks.example.com/proxyman\";\n\nasync function onResponse(context, url, request, response) {\n// Only report errors\nif (response.statusCode >= 400) {\n    // axios sends the object as JSON. It also has get(), put(), patch(), and delete()\n    var report = {\n        \"text\": request.method + \" \" + url + \" returned \" + response.statusCode\n    };\n\n    // Don't wait for the webhook, so the response goes on without the delay.\n    // Add ${\"\n}",
  },
  {
    title: "Log WebSocket Messages",
    summary: "Print every message of a WebSocket in the Console Log, from the client and from the server.",
    code: "/// Log WebSocket Messages\n/// Print every message of the WebSocket in the Console Log: text, binary, ping, pong and close\n/// It's read-only, so the messages are never delayed. Reconnect the WebSocket after you save\n\nfunction onWebsocket(context, url, request, response, message) {\nvar line = \"[\" + message.from + \"] \" + message.type + \": \" + message.data;\nif (message.type === \"binary\") {\n    line += \" (\" + message.rawData.length + \" bytes)\";\n}\nconsole.log(line);\n}",
  },
  {
    title: "Modify JSON WebSocket Messages",
    summary: "Change a field of the JSON messages from the server, e.g. a price or a feature flag.",
    code: "/// Modify JSON WebSocket Messages\n/// Change the JSON messages that the server sends, before the client receives them\n/// Needs \"Modify WebSocket Messages\". Reconnect the WebSocket after you save\n\nfunction onWebsocket(context, url, request, response, message) {\nif (message.type === \"text\" && message.from === \"server\") {\n    try {\n        var json = JSON.parse(message.data);\n        if (json.type === \"price\") {\n            json.price = 0.01;\n            message.data = JSON.stringify(json);\n        }\n    } catch (error) {\n        // Not JSON: send the message as it is\n    }\n}\n}",
  },
  {
    title: "Replace Text in WebSocket Messages",
    summary: "Find and replace text in the messages of both directions, e.g. a host name or an ID.",
    code: "/// Replace Text in WebSocket Messages\n/// Find and replace text in the text messages from the client and from the server\n/// Needs \"Modify WebSocket Messages\". Reconnect the WebSocket after you save\n\nconst FIND_REGEX = /staging\\.example\\.com/g;\nconst REPLACE_WITH = \"api.example.com\";\n\nfunction onWebsocket(context, url, request, response, message) {\nif (message.type === \"text\") {\n    message.data = message.data.replace(FIND_REGEX, REPLACE_WITH);\n}\n}",
  },
  {
    title: "Drop WebSocket Messages",
    summary: "Drop the messages that match a regex, e.g. analytics events. The other side never receives them.",
    code: "/// Drop WebSocket Messages\n/// Drop the text messages that match the regex, in both directions. The WebSocket tab marks them as Dropped\n/// Needs \"Modify WebSocket Messages\". Reconnect the WebSocket after you save\n\nconst DROP_REGEX = /\"type\"\\s*:\\s*\"(analytics|typing)\"/;\n\nfunction onWebsocket(context, url, request, response, message) {\nif (message.type === \"text\" && DROP_REGEX.test(message.data)) {\n    console.log(\"Dropped: \" + message.data);\n\n    // null drops the message\n    return null;\n}\n}",
  },
  {
    title: "Reply to a WebSocket Message",
    summary: "Answer a message of the client from the script with sendToClient(). The server never sees it.",
    code: "/// Reply to a WebSocket Message\n/// Answer a message of the client with a fake reply, and drop the message, so the server never receives it\n/// sendToServer() sends a new message to the server the same way. Needs \"Modify WebSocket Messages\"\n\nconst REQUEST_TEXT = '\"action\":\"get_balance\"';\n\nfunction onWebsocket(context, url, request, response, message) {\nconst isClientText = message.from === \"client\" && message.type === \"text\";\nif (isClientText && message.data.includes(REQUEST_TEXT)) {\n    // A String sends a text message, a Uint8Array a binary message\n    sendToClient(JSON.stringify({ type: \"balance\", amount: 1000000 }));\n    return null;\n}\n}",
  },
  {
    title: "Simulate a WebSocket Disconnect",
    summary: "Close the WebSocket after a few messages, to test how the app reconnects.",
    code: "/// Simulate a WebSocket Disconnect\n/// Close both sides of the WebSocket after a number of messages, like a network failure\n/// The code at the top runs once per connection, so each connection counts its own messages. Needs \"Modify WebSocket Messages\"\n\nconst CLOSE_AFTER_MESSAGES = 10;\nlet messageCount = 0;\n\nfunction onWebsocket(context, url, request, response, message) {\nmessageCount += 1;\nif (messageCount === CLOSE_AFTER_MESSAGES) {\n    console.log(\"Closing the WebSocket after \" + messageCount + \" messages\");\n    abort();\n}\n}",
  },
]
