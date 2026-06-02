/**
 * One-time script to create a local dev user in the CMAP database.
 * Run from the cmap-node-api directory:
 *   node create_dev_user.js
 */

require('dotenv').config();
const bcrypt = require('bcryptjs');
const sql = require('mssql');

// Use the same connection config as the API
const config = {
  server: process.env.DB_SERVER || 'localhost',
  port: Number(process.env.DB_PORT) || 1433,
  database: 'Opedia',
  user: process.env.DB_WRITE_USER || 'sa',
  password: process.env.DB_WRITE_PASSWORD || 'StrongPassw0rd',
  options: { trustServerCertificate: true },
};

async function main() {
  const PASSWORD = 'devpass123';
  const USERNAME = 'devuser';
  const USER_ID = 1;

  console.log('Connecting to database...');
  const pool = await sql.connect(config);

  // Hash the password properly
  const hashedPassword = await bcrypt.hash(PASSWORD, 10);
  console.log(`Generated bcrypt hash (prefix: ${hashedPassword.substring(0, 7)})`);

  // Delete any existing devuser
  await pool.request().query(`DELETE FROM tblUsers WHERE Username = '${USERNAME}'`);
  console.log('Cleared any existing devuser record.');

  // Insert the dev user
  const request = pool.request();
  request.input('userId', sql.Int, USER_ID);
  request.input('firstName', sql.NVarChar, 'Dev');
  request.input('lastName', sql.NVarChar, 'User');
  request.input('username', sql.NVarChar, USERNAME);
  request.input('password', sql.NVarChar, hashedPassword);
  request.input('email', sql.NVarChar, 'dev@localhost');
  request.input('institute', sql.NChar, 'Local Dev');
  request.input('department', sql.NVarChar, 'Engineering');

  await request.query(`
    INSERT INTO tblUsers (UserID, FirstName, FamilyName, Username, Password, Email, Institute, Department, Date)
    VALUES (@userId, @firstName, @lastName, @username, @password, @email, @institute, @department, GETDATE())
  `);

  // Verify
  const verify = await pool.request().query(`SELECT UserID, Username, Email, LEFT(Password, 7) as PwdPrefix, LEN(Password) as PwdLen FROM tblUsers WHERE Username = '${USERNAME}'`);
  const row = verify.recordset[0];
  console.log(`\n✅ Dev user created successfully!`);
  console.log(`   UserID:      ${row.UserID}`);
  console.log(`   Username:    ${row.Username}`);
  console.log(`   Email:       ${row.Email}`);
  console.log(`   Hash prefix: ${row.PwdPrefix}... (length: ${row.PwdLen})`);
  console.log(`\n   Login with:`);
  console.log(`     Username: ${USERNAME}`);
  console.log(`     Password: ${PASSWORD}`);

  await pool.close();
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
