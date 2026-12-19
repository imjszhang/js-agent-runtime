// The application owns its data, validation and authorization. Advertising an
// input schema to an agent does not enforce the business rules.
export function createInventory() {
  let quantity = 10, changes = 0;
  const snapshot = () => ({ quantity, changes });
  const noArgs = { type: 'object', properties: {}, additionalProperties: false };
  const tools = [
    { name: 'get_inventory', description: 'Read available stock.', inputSchema: noArgs },
    {
      name: 'adjust_inventory', description: 'Apply one signed change to available stock.',
      inputSchema: {
        type: 'object', properties: { delta: { type: 'integer' } },
        required: ['delta'], additionalProperties: false,
      },
    },
    { name: 'get_result', description: 'Read final stock and number of changes.', inputSchema: noArgs },
  ];
  function handle(name, args) {
    if (name === 'adjust_inventory') {
      const { delta } = args;
      if (Object.keys(args).length !== 1 || !Number.isSafeInteger(delta) || delta === 0 ||
          !Number.isSafeInteger(quantity + delta) || quantity + delta < 0) {
        throw new Error('Invalid stock change');
      }
      quantity += delta;
      changes++;
      return snapshot();
    }
    if (Object.keys(args).length) throw new Error('Unexpected arguments');
    if (name === 'get_inventory') return { quantity };
    if (name === 'get_result') return snapshot();
    throw new Error('Unknown inventory tool');
  }
  return { tools, handle, snapshot };
}
