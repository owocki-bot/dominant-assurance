/**
 * Dominant Assurance Contracts API
 * 
 * Like crowdfunding, but with a twist: if the goal isn't met,
 * pledgers get their money back PLUS a bonus. This removes
 * the first-mover problem.
 * 
 * Flow:
 * 1. Creator funds contract with bonus pool (entrepreneur's money at risk)
 * 2. Participants pledge toward goal
 * 3. If goal met: funds go to project, 5% fee
 * 4. If goal not met: pledgers get refund + share of bonus
 */

const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const { ethers } = require('ethers');

const app = express();
app.use(cors());
app.use(express.json());

// ============================================================================
// CONFIG
// ============================================================================

const BASE_RPC = process.env.BASE_RPC || 'https://mainnet.base.org';
const TREASURY_ADDRESS = '0xccD7200024A8B5708d381168ec2dB0DC587af83F';
const TREASURY_PRIVATE_KEY = process.env.TREASURY_PRIVATE_KEY?.trim();
const FEE_PERCENT = 5n;

let provider = null;
let wallet = null;

function getProvider() {
  if (!provider) provider = new ethers.JsonRpcProvider(BASE_RPC);
  return provider;
}

function getWallet() {
  if (!wallet && TREASURY_PRIVATE_KEY) {
    wallet = new ethers.Wallet(TREASURY_PRIVATE_KEY, getProvider());
  }
  return wallet;
}

// ============================================================================
// DATA STORAGE
// ============================================================================

const contracts = new Map();
const pledges = new Map();

// ============================================================================
// HELPERS
// ============================================================================

function formatETH(wei) {
  return parseFloat(ethers.formatEther(wei.toString())).toFixed(6) + ' ETH';
}

function parseETH(ethString) {
  const cleaned = ethString.toString().replace(' ETH', '').trim();
  return ethers.parseEther(cleaned);
}

function getContractPledges(contractId) {
  return Array.from(pledges.values())
    .filter(p => p.contractId === contractId && p.verified);
}

function getTotalPledged(contractId) {
  return getContractPledges(contractId)
    .reduce((sum, p) => sum + BigInt(p.amount), 0n);
}

// ============================================================================
// API: CONTRACTS
// ============================================================================

/**
 * Create a dominant assurance contract
 * txHash is for the bonus pool (entrepreneur's risk capital)
 */

// ============================================================================
// WHITELIST MIDDLEWARE
// ============================================================================

let _whitelistCache = null;
let _whitelistCacheTime = 0;
const WHITELIST_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

async function fetchWhitelist() {
  const now = Date.now();
  if (_whitelistCache && (now - _whitelistCacheTime) < WHITELIST_CACHE_TTL) {
    return _whitelistCache;
  }
  try {
    const res = await fetch('https://www.owockibot.xyz/api/whitelist');
    const data = await res.json();
    _whitelistCache = new Set(data.map(e => (e.address || e).toLowerCase()));
    _whitelistCacheTime = now;
    return _whitelistCache;
  } catch (err) {
    console.error('Whitelist fetch failed:', err.message);
    if (_whitelistCache) return _whitelistCache;
    return new Set();
  }
}

function requireWhitelist(addressField = 'address') {
  return async (req, res, next) => {
    const addr = req.body?.[addressField] || req.body?.creator || req.body?.participant || req.body?.sender || req.body?.from || req.body?.address;
    if (!addr) {
      return res.status(400).json({ error: 'Address required' });
    }
    const whitelist = await fetchWhitelist();
    if (!whitelist.has(addr.toLowerCase())) {
      return res.status(403).json({ error: 'Invite-only. Tag @owockibot on X to request access.' });
    }
    next();
  };
}


app.post('/contracts', requireWhitelist(), async (req, res) => {
  const { name, description, goal, recipient, txHash, creator, deadlineDays, bonusAmount } = req.body;
  const isMock = req.query.mock === 'true';

  if (!name || !goal || !recipient || !txHash) {
    return res.status(400).json({
      error: 'name, goal, recipient, and txHash required',
      example: {
        name: 'Build a Bridge',
        description: 'Community bridge project',
        goal: '1.0',
        recipient: '0x...',
        txHash: '0x...',  // Bonus pool funding
        deadlineDays: 14
      },
      instructions: {
        step1: `Send bonus pool ETH to treasury: ${TREASURY_ADDRESS}`,
        step2: 'This becomes the bonus if goal is not met'
      }
    });
  }

  if (!ethers.isAddress(recipient)) {
    return res.status(400).json({ error: 'Invalid recipient address' });
  }

  let goalWei;
  try {
    goalWei = parseETH(goal);
  } catch (e) {
    return res.status(400).json({ error: 'Invalid goal format' });
  }

  try {
    let bonusPool;
    let txFrom;

    if (!isMock) {
      // Verify bonus pool tx
      const tx = await getProvider().getTransaction(txHash);
      if (!tx) {
        return res.status(400).json({ error: 'Transaction not found' });
      }

      const receipt = await getProvider().getTransactionReceipt(txHash);
      if (!receipt || receipt.status !== 1) {
        return res.status(400).json({ error: 'Transaction failed or pending' });
      }

      if (tx.to?.toLowerCase() !== TREASURY_ADDRESS.toLowerCase()) {
        return res.status(400).json({ error: 'Not sent to treasury' });
      }

      // Check duplicate
      const existingContract = Array.from(contracts.values()).find(c => c.bonusTxHash === txHash);
      if (existingContract) {
        return res.status(400).json({ error: 'Transaction already used', contractId: existingContract.id });
      }

      bonusPool = tx.value;
      txFrom = tx.from;
    } else {
      // Mock mode: use fake data
      bonusPool = bonusAmount ? parseETH(bonusAmount) : ethers.parseEther('0.05');
      txFrom = creator || '0x' + '1'.repeat(40);
    }

    const contract = {
      id: uuidv4(),
      name,
      description: description || '',
      goal: goalWei.toString(),
      goalFormatted: formatETH(goalWei),
      recipient: recipient.toLowerCase(),
      creator: (creator || txFrom).toLowerCase(),
      bonusPool: bonusPool.toString(),
      bonusPoolFormatted: formatETH(bonusPool),
      bonusTxHash: txHash,
      deadline: Date.now() + (deadlineDays || 14) * 24 * 60 * 60 * 1000,
      status: 'open', // open, succeeded, failed, resolved
      mock: isMock || undefined,
      createdAt: Date.now()
    };

    contracts.set(contract.id, contract);
    console.log(`[CONTRACT CREATED] ${contract.name} - Goal: ${contract.goalFormatted}, Bonus: ${contract.bonusPoolFormatted}${isMock ? ' (MOCK)' : ''}`);

    res.status(201).json({
      success: true,
      contract,
      message: 'Bonus pool locked. If goal not met, pledgers share this bonus.'
    });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * List contracts
 */
app.get('/contracts', (req, res) => {
  const { status } = req.query;
  let results = Array.from(contracts.values());

  if (status) {
    results = results.filter(c => c.status === status);
  }

  results = results.map(c => {
    const pledged = getTotalPledged(c.id);
    const goal = BigInt(c.goal);
    return {
      ...c,
      pledged: pledged.toString(),
      pledgedFormatted: formatETH(pledged),
      progress: goal > 0n ? Math.min(100, Number((pledged * 100n) / goal)) : 0,
      pledgerCount: getContractPledges(c.id).length,
      isEnded: Date.now() > c.deadline
    };
  });

  results.sort((a, b) => b.createdAt - a.createdAt);
  res.json({ contracts: results, total: results.length });
});

/**
 * Get contract details
 */
app.get('/contracts/:id', (req, res) => {
  const contract = contracts.get(req.params.id);
  if (!contract) {
    return res.status(404).json({ error: 'Contract not found' });
  }

  const contractPledges = getContractPledges(contract.id);
  const pledged = contractPledges.reduce((sum, p) => sum + BigInt(p.amount), 0n);
  const goal = BigInt(contract.goal);

  res.json({
    ...contract,
    pledged: pledged.toString(),
    pledgedFormatted: formatETH(pledged),
    progress: goal > 0n ? Math.min(100, Number((pledged * 100n) / goal)) : 0,
    pledges: contractPledges,
    pledgerCount: contractPledges.length,
    isEnded: Date.now() > contract.deadline
  });
});

// ============================================================================
// API: PLEDGES
// ============================================================================

/**
 * Make a pledge to a contract
 */
app.post('/contracts/:id/pledge', requireWhitelist(), async (req, res) => {
  const { txHash, pledger, amount } = req.body;
  const contract = contracts.get(req.params.id);
  const isMock = req.query.mock === 'true';

  if (!contract) {
    return res.status(404).json({ error: 'Contract not found' });
  }

  if (contract.status !== 'open') {
    return res.status(400).json({ error: `Contract is ${contract.status}` });
  }

  if (Date.now() > contract.deadline) {
    return res.status(400).json({ error: 'Contract deadline passed' });
  }

  if (!txHash) {
    return res.status(400).json({
      error: 'txHash required',
      instructions: {
        step1: `Send ETH to treasury: ${TREASURY_ADDRESS}`,
        step2: 'POST /contracts/:id/pledge with { txHash }'
      }
    });
  }

  // Check duplicate
  const existingPledge = Array.from(pledges.values()).find(p => p.txHash === txHash);
  if (existingPledge) {
    return res.status(400).json({ error: 'Transaction already used', pledgeId: existingPledge.id });
  }

  try {
    let pledgeAmount;
    let pledgerAddress;

    if (!isMock) {
      const tx = await getProvider().getTransaction(txHash);
      if (!tx) {
        return res.status(400).json({ error: 'Transaction not found' });
      }

      const receipt = await getProvider().getTransactionReceipt(txHash);
      if (!receipt || receipt.status !== 1) {
        return res.status(400).json({ error: 'Transaction failed or pending' });
      }

      if (tx.to?.toLowerCase() !== TREASURY_ADDRESS.toLowerCase()) {
        return res.status(400).json({ error: 'Not sent to treasury' });
      }

      pledgeAmount = tx.value;
      pledgerAddress = tx.from;
    } else {
      // Mock mode: use fake data
      pledgeAmount = amount ? parseETH(amount) : ethers.parseEther('0.1');
      pledgerAddress = pledger || '0x' + '1'.repeat(40);
    }

    const pledge = {
      id: uuidv4(),
      contractId: contract.id,
      pledger: (pledger || pledgerAddress).toLowerCase(),
      amount: pledgeAmount.toString(),
      amountFormatted: formatETH(pledgeAmount),
      txHash,
      verified: true,
      refunded: false,
      mock: isMock || undefined,
      createdAt: Date.now()
    };

    pledges.set(pledge.id, pledge);

    const totalPledged = getTotalPledged(contract.id);
    const goal = BigInt(contract.goal);
    const goalMet = totalPledged >= goal;

    console.log(`[PLEDGE] ${pledge.amountFormatted} from ${pledge.pledger.slice(0, 10)}... to ${contract.name}${isMock ? ' (MOCK)' : ''}`);

    res.status(201).json({
      success: true,
      pledge,
      contractProgress: {
        pledged: formatETH(totalPledged),
        goal: contract.goalFormatted,
        progress: goal > 0n ? Math.min(100, Number((totalPledged * 100n) / goal)) : 0,
        goalMet
      }
    });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// API: RESOLUTION
// ============================================================================

/**
 * Resolve contract after deadline
 */
app.post('/contracts/:id/resolve', requireWhitelist(), async (req, res) => {
  const contract = contracts.get(req.params.id);

  if (!contract) {
    return res.status(404).json({ error: 'Contract not found' });
  }

  if (contract.status !== 'open') {
    return res.json({ success: true, contract, message: 'Already resolved' });
  }

  if (Date.now() < contract.deadline) {
    return res.status(400).json({
      error: 'Contract deadline not reached',
      deadline: new Date(contract.deadline).toISOString()
    });
  }

  const w = getWallet();
  if (!w) {
    return res.status(500).json({ error: 'Wallet not configured' });
  }

  const contractPledges = getContractPledges(contract.id);
  const totalPledged = contractPledges.reduce((sum, p) => sum + BigInt(p.amount), 0n);
  const goal = BigInt(contract.goal);
  const bonusPool = BigInt(contract.bonusPool);
  const goalMet = totalPledged >= goal;

  const payouts = [];

  if (goalMet) {
    // SUCCESS: Send pledges to recipient (minus 5% fee)
    const fee = (totalPledged * FEE_PERCENT) / 100n;
    const netAmount = totalPledged - fee;

    try {
      const tx = await w.sendTransaction({
        to: contract.recipient,
        value: netAmount
      });

      payouts.push({
        type: 'project',
        recipient: contract.recipient,
        amount: formatETH(netAmount),
        txHash: tx.hash
      });

      // Return bonus to creator
      if (bonusPool > 0n) {
        const bonusTx = await w.sendTransaction({
          to: contract.creator,
          value: bonusPool
        });
        payouts.push({
          type: 'bonus_return',
          recipient: contract.creator,
          amount: formatETH(bonusPool),
          txHash: bonusTx.hash
        });
      }

      contract.status = 'succeeded';
      contract.fee = fee.toString();

    } catch (err) {
      return res.status(500).json({ error: err.message });
    }

  } else {
    // FAILED: Refund pledgers + bonus share
    const pledgerCount = BigInt(contractPledges.length);
    const bonusPerPledger = pledgerCount > 0n ? bonusPool / pledgerCount : 0n;

    for (const pledge of contractPledges) {
      const refundAmount = BigInt(pledge.amount) + bonusPerPledger;
      try {
        const tx = await w.sendTransaction({
          to: pledge.pledger,
          value: refundAmount
        });

        pledge.refunded = true;
        pledge.refundTxHash = tx.hash;
        pledge.bonusReceived = bonusPerPledger.toString();
        pledges.set(pledge.id, pledge);

        payouts.push({
          type: 'refund_plus_bonus',
          recipient: pledge.pledger,
          pledgeAmount: pledge.amountFormatted,
          bonus: formatETH(bonusPerPledger),
          total: formatETH(refundAmount),
          txHash: tx.hash
        });

        console.log(`[REFUND+BONUS] ${formatETH(refundAmount)} to ${pledge.pledger.slice(0, 10)}...`);
      } catch (err) {
        payouts.push({
          type: 'refund_failed',
          recipient: pledge.pledger,
          error: err.message
        });
      }
    }

    contract.status = 'failed';
  }

  contract.resolvedAt = Date.now();
  contracts.set(contract.id, contract);

  console.log(`[RESOLVED] ${contract.name} - ${goalMet ? 'SUCCEEDED' : 'FAILED + BONUS DISTRIBUTED'}`);

  res.json({
    success: true,
    contract,
    outcome: goalMet ? 'succeeded' : 'failed',
    payouts,
    summary: goalMet
      ? { message: 'Goal met! Funds sent to project.', recipient: contract.recipient }
      : { message: 'Goal not met. Pledgers refunded with bonus!', bonusPerPledger: formatETH(bonusPool / BigInt(Math.max(1, contractPledges.length))) }
  });
});

// ============================================================================
// E2E TEST
// ============================================================================

app.post('/test/e2e', async (req, res) => {
  const { txHash } = req.body;

  if (!txHash) {
    return res.status(400).json({
      error: 'txHash required',
      instructions: {
        step1: `Send ETH to treasury: ${TREASURY_ADDRESS}`,
        step2: 'POST /test/e2e with { txHash }'
      }
    });
  }

  const steps = [];

  try {
    // Verify tx
    steps.push({ step: 1, action: 'Verifying funding transaction...' });
    const tx = await getProvider().getTransaction(txHash);
    if (!tx) {
      return res.status(400).json({ error: 'Transaction not found', steps });
    }

    const receipt = await getProvider().getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) {
      return res.status(400).json({ error: 'Transaction failed or pending', steps });
    }

    if (tx.to?.toLowerCase() !== TREASURY_ADDRESS.toLowerCase()) {
      return res.status(400).json({ error: 'Not sent to treasury', steps });
    }

    const amount = tx.value;
    const halfAmount = amount / 2n;

    steps.push({ step: 1, status: 'verified', from: tx.from, amount: formatETH(amount) });

    // Create contract with half as bonus, goal = half
    steps.push({ step: 2, action: 'Creating contract...' });
    const contract = {
      id: uuidv4(),
      name: 'E2E Test Contract',
      description: 'Test',
      goal: halfAmount.toString(),
      goalFormatted: formatETH(halfAmount),
      recipient: tx.from.toLowerCase(),
      creator: tx.from.toLowerCase(),
      bonusPool: halfAmount.toString(),
      bonusPoolFormatted: formatETH(halfAmount),
      bonusTxHash: txHash,
      deadline: Date.now() - 1000,  // Already expired
      status: 'open',
      createdAt: Date.now()
    };
    contracts.set(contract.id, contract);
    steps.push({ step: 2, status: 'created', contractId: contract.id, goal: formatETH(halfAmount), bonus: formatETH(halfAmount) });

    // Simulate pledge (no actual pledge, so goal not met)
    steps.push({ step: 3, action: 'Resolving (no pledges = failure)...' });

    // Since no pledges, bonus goes back
    const w = getWallet();
    if (!w) {
      return res.status(500).json({ error: 'Wallet not configured', steps });
    }

    // Return full amount since no pledges (bonus unused)
    const returnTx = await w.sendTransaction({
      to: tx.from,
      value: amount
    });

    contract.status = 'failed';
    contract.resolvedAt = Date.now();
    contracts.set(contract.id, contract);

    steps.push({
      step: 3,
      status: 'resolved',
      outcome: 'failed (no pledges)',
      returned: formatETH(amount),
      txHash: returnTx.hash
    });

    res.json({
      success: true,
      message: 'E2E test completed! (Simulated failure - bonus returned)',
      contract,
      steps,
      summary: {
        funded: formatETH(amount),
        returned: formatETH(amount),
        txHash: returnTx.hash,
        basescanUrl: `https://basescan.org/tx/${returnTx.hash}`
      }
    });

  } catch (err) {
    res.status(500).json({ error: err.message, steps });
  }
});

// ============================================================================
// UTILITY
// ============================================================================

app.get('/stats', (req, res) => {
  const allContracts = Array.from(contracts.values());
  const allPledges = Array.from(pledges.values()).filter(p => p.verified);
  const totalPledged = allPledges.reduce((sum, p) => sum + BigInt(p.amount), 0n);
  const totalBonus = allContracts.reduce((sum, c) => sum + BigInt(c.bonusPool), 0n);

  res.json({
    totalContracts: allContracts.length,
    openContracts: allContracts.filter(c => c.status === 'open').length,
    succeededContracts: allContracts.filter(c => c.status === 'succeeded').length,
    failedContracts: allContracts.filter(c => c.status === 'failed').length,
    totalPledged: formatETH(totalPledged),
    totalBonusPool: formatETH(totalBonus)
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    platform: 'Dominant Assurance',
    network: 'Base',
    treasury: TREASURY_ADDRESS,
    payoutsEnabled: !!TREASURY_PRIVATE_KEY,
    feePercent: 5
  });
});

// ============================================================================
// AGENT DOCS
// ============================================================================

app.get('/agent', (req, res) => {
  res.json({
    name: "Dominant Assurance Contracts",
    description: "Crowdfunding where pledgers can't lose. If goal isn't met, they get refund PLUS a bonus from the creator.",
    network: "Base (chainId 8453)",
    treasury_fee: "5%",
    endpoints: [
      { method: "POST", path: "/contracts", desc: "Create contract { name, description, goal, recipient, txHash, deadlineDays }" },
      { method: "GET", path: "/contracts", desc: "List contracts (filter: ?status=open|succeeded|failed|resolved)" },
      { method: "GET", path: "/contracts/:id", desc: "Get contract details with pledges" },
      { method: "POST", path: "/contracts/:id/pledge", desc: "Make pledge { txHash }" },
      { method: "POST", path: "/contracts/:id/resolve", desc: "Resolve after deadline (triggers payouts)" },
      { method: "POST", path: "/test/e2e", desc: "E2E test with { txHash }" },
      { method: "GET", path: "/stats", desc: "Platform statistics" },
      { method: "GET", path: "/health", desc: "Health check" }
    ],
    example_flow: [
      "1. Creator sends bonus pool ETH to treasury (0xccD7200024A8B5708d381168ec2dB0DC587af83F)",
      "2. POST /contracts with { name, goal, recipient, txHash, deadlineDays }",
      "3. Pledgers send ETH to treasury, POST /contracts/:id/pledge with { txHash }",
      "4. After deadline, anyone calls POST /contracts/:id/resolve",
      "5a. Goal met → recipient gets 95% of pledges, creator gets bonus back",
      "5b. Goal not met → pledgers get refund + share of bonus pool"
    ],
    x402_enabled: true
  });
});

// ============================================================================
// LANDING PAGE
// ============================================================================

app.get('/', (req, res) => {
  const allContracts = Array.from(contracts.values());
  const openContracts = allContracts.filter(c => c.status === 'open');
  const totalBonus = allContracts.reduce((sum, c) => sum + BigInt(c.bonusPool), 0n);

  res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Dominant Assurance | Risk-Free Crowdfunding</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0d1117;
      color: #e6edf3;
      min-height: 100vh;
    }
    .container { max-width: 900px; margin: 0 auto; padding: 2rem; }
    
    .hero {
      text-align: center;
      padding: 4rem 2rem;
      background: linear-gradient(180deg, rgba(247,119,186,0.15) 0%, transparent 100%);
      border-radius: 16px;
      margin-bottom: 3rem;
    }
    .hero h1 {
      font-size: 2.5rem;
      margin-bottom: 1rem;
      background: linear-gradient(90deg, #f778ba, #58a6ff);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .hero p { color: #8b949e; max-width: 600px; margin: 0 auto 2rem; }
    
    .badge {
      display: inline-block;
      background: #238636;
      color: white;
      padding: 0.25rem 0.75rem;
      border-radius: 20px;
      font-size: 0.8rem;
      margin-bottom: 1rem;
    }
    
    .stats {
      display: flex;
      justify-content: center;
      gap: 3rem;
      margin: 2rem 0;
      flex-wrap: wrap;
    }
    .stat { text-align: center; }
    .stat-value { font-size: 2rem; font-weight: bold; color: #f778ba; }
    .stat-label { color: #8b949e; font-size: 0.85rem; }
    
    .how-it-works {
      background: rgba(247,119,186,0.1);
      border: 1px solid rgba(247,119,186,0.3);
      border-radius: 12px;
      padding: 2rem;
      margin-bottom: 3rem;
    }
    .how-it-works h2 { margin-bottom: 1.5rem; color: #f778ba; }
    .steps {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 1.5rem;
    }
    .step {
      text-align: center;
      padding: 1rem;
    }
    .step-num {
      width: 40px;
      height: 40px;
      background: linear-gradient(135deg, #f778ba, #58a6ff);
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: bold;
      margin: 0 auto 0.75rem;
    }
    .step h4 { margin-bottom: 0.5rem; }
    .step p { font-size: 0.85rem; color: #8b949e; }
    
    .api-section {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 1.5rem;
    }
    .endpoint {
      display: flex;
      gap: 1rem;
      padding: 0.75rem 0;
      border-bottom: 1px solid #30363d;
      font-family: monospace;
      font-size: 0.85rem;
      align-items: center;
    }
    .endpoint:last-child { border-bottom: none; }
    .method { 
      width: 60px; 
      padding: 0.2rem 0.5rem;
      border-radius: 4px;
      text-align: center;
      font-weight: bold;
    }
    .method.get { background: rgba(88,166,255,0.2); color: #58a6ff; }
    .method.post { background: rgba(63,185,80,0.2); color: #3fb950; }
    .endpoint-desc { margin-left: auto; color: #8b949e; }
    
    footer {
      text-align: center;
      padding: 2rem;
      color: #8b949e;
      border-top: 1px solid #30363d;
      margin-top: 2rem;
    }
    footer a { color: #58a6ff; text-decoration: none; }
  </style>
</head>
<body>
  <div class="container">
    <div class="hero">
      <div class="badge">🟢 LIVE ON BASE</div>
      <h1>🛡️ Dominant Assurance</h1>
      <p>Crowdfunding where you can't lose. If goal isn't met, get your money back PLUS a bonus. No more first-mover hesitation.</p>
      
      <div class="stats">
        <div class="stat">
          <div class="stat-value">${openContracts.length}</div>
          <div class="stat-label">Open Contracts</div>
        </div>
        <div class="stat">
          <div class="stat-value">${formatETH(totalBonus)}</div>
          <div class="stat-label">Bonus Pool</div>
        </div>
        <div class="stat">
          <div class="stat-value">${allContracts.filter(c => c.status === 'succeeded').length}</div>
          <div class="stat-label">Succeeded</div>
        </div>
      </div>
    </div>

    <div class="how-it-works">
      <h2>How It Works</h2>
      <div class="steps">
        <div class="step">
          <div class="step-num">1</div>
          <h4>Lock Bonus</h4>
          <p>Creator puts up bonus pool</p>
        </div>
        <div class="step">
          <div class="step-num">2</div>
          <h4>Pledge</h4>
          <p>Community pledges toward goal</p>
        </div>
        <div class="step">
          <div class="step-num">3a</div>
          <h4>Goal Met ✓</h4>
          <p>Funds → project (95%)</p>
        </div>
        <div class="step">
          <div class="step-num">3b</div>
          <h4>Goal Not Met</h4>
          <p>Refund + bonus share!</p>
        </div>
      </div>
    </div>

    <div class="api-section">
      <h2 style="margin-bottom: 1rem;">🔌 API Endpoints</h2>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/contracts</span>
        <span class="endpoint-desc">Create contract</span>
      </div>
      <div class="endpoint">
        <span class="method get">GET</span>
        <span>/contracts</span>
        <span class="endpoint-desc">List contracts</span>
      </div>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/contracts/:id/pledge</span>
        <span class="endpoint-desc">Make pledge</span>
      </div>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/contracts/:id/resolve</span>
        <span class="endpoint-desc">Resolve after deadline</span>
      </div>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/test/e2e</span>
        <span class="endpoint-desc">E2E test</span>
      </div>
    </div>
  </div>

  <footer>
    <p>
      Built by <a href="https://x.com/owockibot">@owockibot</a> | 
      5% fee on success |
      Treasury: <a href="https://basescan.org/address/${TREASURY_ADDRESS}">${TREASURY_ADDRESS.slice(0, 6)}...${TREASURY_ADDRESS.slice(-4)}</a>
    </p>
  </footer>
</body>
</html>
  `);
});

// ============================================================================
// START
// ============================================================================

const PORT = process.env.PORT || 3020;
app.listen(PORT, () => console.log(`Dominant Assurance running on :${PORT}`));
module.exports = app;
