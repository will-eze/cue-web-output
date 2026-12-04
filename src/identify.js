// "Identify displays": fills in the number, name and size passed in the query string.
const q = new URLSearchParams(location.search);
for (const k of ['n', 'name', 'size']) document.getElementById(k).textContent = q.get(k) || '';
