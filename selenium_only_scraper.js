import { Builder, By } from "selenium-webdriver";
import chrome from "selenium-webdriver/chrome.js";
import { google } from "googleapis";
import dotenv from "dotenv";
import pLimit from "p-limit";

dotenv.config(); // Load .env

// Google Sheets auth
const auth = new google.auth.GoogleAuth({
  keyFile: "plasma-renderer-473620-e5-1d4eb7ddd508.json",
  scopes: ["https://www.googleapis.com/auth/spreadsheets"],
});
const sheets = google.sheets({ version: "v4", auth });

// Sheet ID
const SPREADSHEET_ID = process.env.SPREADSHEET_ID;

// Regex to extract emails
const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

// Common pages to check
const CONTACT_PATHS = ["/contact", "/about", "/support", "/help"];

// Domains / placeholder emails to filter out
const BLACKLIST_DOMAINS = [
  "sentry.io",
  "sentry-next.wixpress.com",
  "sentry.wixpress.com",
  "wixpress.com",
  "user@domain.com"
];

// Create Selenium Chrome driver
async function createDriver() {
  const options = new chrome.Options().addArguments("--no-sandbox");
  if (process.env.HEADLESS === "true") {
    options.addArguments("--headless=new");
  }
  return await new Builder().forBrowser("chrome").setChromeOptions(options).build();
}

// Scroll page to bottom for dynamic content
async function scrollPage(driver) {
  const distance = 500;
  for (let i = 0; i < 20; i++) { // max 20 scrolls
    await driver.executeScript(`window.scrollBy(0, ${distance})`);
    await driver.sleep(500); // wait for content to load
  }
}

// Clean and filter emails
function cleanEmails(emails) {
  return emails
    .map(e => e.split("?")[0].toLowerCase()) // remove ?subject= etc
    .filter(email => !BLACKLIST_DOMAINS.some(domain => email.includes(domain))); // filter junk
}

// Extract emails from a website
async function extractEmails(driver, url) {
  try {
    await driver.get(url);
    await driver.sleep(500);
    await scrollPage(driver);

    let pageSource = await driver.getPageSource();
    let emails = pageSource.match(EMAIL_REGEX) || [];

    // Check mailto: links
    const mailtoLinks = await driver.findElements(By.css("a[href^='mailto:']"));
    for (let link of mailtoLinks) {
      const href = await link.getAttribute("href");
      emails.push(href.replace("mailto:", "").split("?")[0]);
    }

    // Check common pages if no emails
    for (let path of CONTACT_PATHS) {
      try {
        await driver.get(url + path);
        await driver.sleep(500);
        await scrollPage(driver);
        const source = await driver.getPageSource();
        emails = emails.concat(source.match(EMAIL_REGEX) || []);

        const links = await driver.findElements(By.css("a[href^='mailto:']"));
        for (let link of links) {
          const href = await link.getAttribute("href");
          emails.push(href.replace("mailto:", "").split("?")[0]);
        }
      } catch {}
    }

    // Deduplicate and clean
    return [...new Set(cleanEmails(emails))];
  } catch {
    return [];
  }
}

// Process a single website
async function processWebsite(website, rowIndex) {
  const driver = await createDriver();
  const normalizedUrl = website.startsWith("http") ? website : `https://${website}`;

  // Mark in-progress
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `Sheet1!C${rowIndex + 2}`,
    valueInputOption: "RAW",
    requestBody: { values: [["In Progress"]] },
  });

  let emails = [];
  let note = "";

  try {
    emails = await extractEmails(driver, normalizedUrl);
  } catch (err) {
    note = err.message;
  }

  let emailString = emails.length > 0 ? emails.join(", ") : "";
  if (!emailString && !note) note = "No email found";

  // Update sheet (columns B–E: Emails | 1 | TRUE | Note)
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `Sheet1!B${rowIndex + 2}:E${rowIndex + 2}`,
    valueInputOption: "RAW",
    requestBody: { values: [[emailString, "1", "TRUE", note]] },
  });

  await driver.quit();
}

// Main function
async function main() {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: "Sheet1!A2:D11000",
  });

  const rows = res.data.values || [];
  console.log(`Total rows fetched: ${rows.length}`);

  // Only process rows where column D is blank
  const tasks = rows
    .map((row, i) => {
      const website = row[0];
      const doneRaw = row[3];
      const done = (doneRaw === undefined || doneRaw === null) ? "" : String(doneRaw).trim();
      return { website, done, rowIndex: i };
    })
    .filter(r => r.website && r.done === "");

  console.log(`Websites remaining to scan: ${tasks.length}`);

  const limit = pLimit(Number(process.env.CONCURRENCY) || 3);
  const promises = [];

  for (let task of tasks) {
    promises.push(limit(() => processWebsite(task.website, task.rowIndex)));
  }

  await Promise.all(promises);
  console.log("✅ All done.");
}

main().catch(console.error);
