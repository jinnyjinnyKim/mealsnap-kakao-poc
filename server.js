// MealSnap × 카카오 챗봇 PoC 서버 (독립 실행 · DB 없음)
//
// 목적: "냉장고와 연결되면 이렇게 쓸 수 있다"를 보여주는 데모용 최소 서버.
// 실제 MealSnap 백엔드(bee0 내부, 외부 접근 불가)를 그대로 노출하는 대신,
// 유통기한 지난 식재료를 "그럴듯한 고정 목업"으로 응답한다.
// 카카오 응답 스키마/재구매(마켓컬리 검색) 링크 로직은 본 서버(backend/src/services/kakaoService.js)와 동일하게 맞췄다.

const express = require('express');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public')); // 정적 이미지 서빙

// 요청 헤더 디버그
app.use((req, _res, next) => {
	console.log(`${new Date().toISOString()} ${req.method} ${req.url}`);
	if (req.method === 'POST' && req.url === '/api/kakao/webhook') {
		console.log(`  protocol=${req.protocol}, host=${req.get('host')}, x-forwarded-proto=${req.get('x-forwarded-proto')}, x-forwarded-host=${req.get('x-forwarded-host')}`);
	}
	next();
});

const PORT = process.env.PORT || 4000; // Render 는 PORT 를 주입한다. 로컬: 4000


// ── 그럴듯한 고정 목업: 유통기한 지난 식재료 (오늘 기준 과거 날짜) ──
// days_overdue = 며칠 지났는지(양수). 실제 앱에선 DB의 expiry_date 로 계산되지만 여기선 고정.

// 상태별 이미지 URL (static 파일)
const getImageUrl = (req, filename) => {
	// Render의 X-Forwarded-* 헤더 우선, 없으면 직접 요청 정보 사용
	const protocol = req.get('x-forwarded-proto') || req.protocol || 'https';
	const host = req.get('x-forwarded-host') || req.get('host') || `localhost:${PORT}`;
	const timestamp = new Date().getTime();
	const url = `${protocol}://${host}/${filename}?v=${timestamp}`;
	console.log(`[getImageUrl] filename=${filename}, url=${url}`);
	return url;
};

const EXPIRED_ITEMS = [
	{ name: '시금치', days_overdue: 5, expiry_date: '2026-07-01', expiry_status: 'expired', days_until_expiry: -5 },
	{ name: '닭가슴살', days_overdue: 4, expiry_date: '2026-07-02', expiry_status: 'expired', days_until_expiry: -4 },
	{ name: '우유', days_overdue: 3, expiry_date: '2026-07-03', expiry_status: 'expired', days_until_expiry: -3 },
	{ name: '두부', days_overdue: 2, expiry_date: '2026-07-04', expiry_status: 'expired', days_until_expiry: -2 },
	{ name: '계란', days_overdue: 1, expiry_date: '2026-07-05', expiry_status: 'expired', days_until_expiry: -1 },
];

// 냉장고 전체 재료(만료 제외) 목업 — '냉장고 관리'에서 요약 표시용
const FRESH_ITEMS = [
	{ name: '양파', status: '신선', detail: '12일 남음', expiry_status: 'fresh', days_until_expiry: 12 },
	{ name: '당근', status: '신선', detail: '9일 남음', expiry_status: 'fresh', days_until_expiry: 9 },
	{ name: '고추장', status: '신선', detail: '40일 남음', expiry_status: 'fresh', days_until_expiry: 40 },
	{ name: '간장', status: '신선', detail: '120일 남음', expiry_status: 'fresh', days_until_expiry: 120 },
	{ name: '대파', status: '임박', detail: '2일 남음', expiry_status: 'approaching', days_until_expiry: 2 },
];

const MAX_LIST_ITEMS = 4; // 카카오 listCard 최대 5행

// 마켓컬리 검색 링크. 쿠팡은 봇/외부 접근을 403으로 막아 카카오 링크에서 안 열리지만,
// 컬리는 자동 접근도 200으로 허용해 인앱 브라우저 호환성이 좋다.
const KURLY_SEARCH_BASE = 'https://www.kurly.com/search';
function rebuyUrl(productName) {
	return `${KURLY_SEARCH_BASE}?sword=${encodeURIComponent(productName || '')}`;
}

const QUICK_REPLIES = [
	{ label: '냉장고 관리', action: 'message', messageText: '냉장고관리' },
	{ label: '재료 재구매', action: 'message', messageText: '재료 재구매' },
];

// 가전 기기 목록 (메모리 저장소)
const APPLIANCES = [
	{
		id: 'air_purifier',
		name: '공기청정기',
		status: 'on'
	},
	{
		id: 'robot_vacuum',
		name: '로봇청소기',
		status: 'on'
	},
	{
		id: 'air_conditioner',
		name: '에어컨',
		status: 'on'
	},
	{
		id: 'dehumidifier',
		name: '제습기',
		status: 'off'
	}
];

// 기기명으로 기기 찾기
function findAppliance(name) {
	return APPLIANCES.find(app => app.name === name);
}

// 상태 변경
function changeApplianceStatus(name, newStatus) {
	const appliance = findAppliance(name);
	if (appliance) {
		appliance.status = newStatus;
		return appliance;
	}
	return null;
}


// 카카오 응답 래퍼 (기본 메뉴용 - quickReplies 포함)
function wrap(outputs) {
	return { version: '2.0', template: { outputs, quickReplies: QUICK_REPLIES } };
}

// 폴백 블록 응답 래퍼 (자연어 발화용 - quickReplies 제외)
function wrapFallback(outputs) {
	return { version: '2.0', template: { outputs } };
}

// 만료 항목 → 마켓컬리 재구매 링크가 달린 listCard (이미지 포함)
function expiredListCard(items, headerTitle, req) {
	const shown = items.slice(0, MAX_LIST_ITEMS);
	return {
		listCard: {
			header: { title: headerTitle },
			items: shown.map((it) => ({
				title: it.name,
				description: `${it.days_overdue}일 지남 (${it.expiry_date})`,
				imageUrl: getImageUrl(req, 'expired.png'),
				link: { web: rebuyUrl(it.name) },
			})),
		},
	};
}

// [재료 재구매] 만료 항목 → 마켓컬리 검색 링크
function buildRebuyResponse(req) {
	if (EXPIRED_ITEMS.length === 0) {
		return wrap([{ simpleText: { text: '재구매가 필요한(유통기한 지난) 재료가 없습니다' } }]);
	}
	return wrap([expiredListCard(EXPIRED_ITEMS, '재구매가 필요한 재료', req)]);
}

// [냉장고 관리] carousel 안에 만료/임박/신선 카테고리별 listCard.
function buildFridgeResponse(req) {
	const approaching = FRESH_ITEMS.filter((i) => i.status === '임박');
	const fresh = FRESH_ITEMS.filter((i) => i.status === '신선');

	const carouselItems = [];

	// 1. 만료 항목
	carouselItems.push({
		header: { title: `만료 항목 (${EXPIRED_ITEMS.length}개)` },
		items: EXPIRED_ITEMS.slice(0, MAX_LIST_ITEMS).map((it) => ({
			title: it.name,
			description: `${it.days_overdue}일 지남 (${it.expiry_date})`,
			imageUrl: getImageUrl(req, 'expired.png'),
			link: { web: rebuyUrl(it.name) },
		})),
	});

	// 2. 임박 항목
	if (approaching.length > 0) {
		carouselItems.push({
			header: { title: `임박 항목 (${approaching.length}개)` },
			items: approaching.slice(0, MAX_LIST_ITEMS).map((it) => ({
				title: it.name,
				description: `${it.detail}`,
				imageUrl: getImageUrl(req, 'approaching.png'),
			})),
		});
	}

	// 3. 신선 항목
	if (fresh.length > 0) {
		carouselItems.push({
			header: { title: `신선 항목 (${fresh.length}개)` },
			items: fresh.slice(0, MAX_LIST_ITEMS).map((it) => ({
				title: it.name,
				description: `${it.detail}`,
				imageUrl: getImageUrl(req, 'fresh.png'),
			})),
		});
	}

	return wrap([{ carousel: { type: 'listCard', items: carouselItems } }]);
}

// 가전 제어 응답 생성 (basicCard 캐루셀)
function buildApplianceResponse(req) {
	const carouselItems = APPLIANCES.map(appliance => ({
		title: appliance.name,
		description: `상태: ${appliance.status === 'on' ? '켜짐' : '꺼짐'}`,
		thumbnail: {
			imageUrl: getImageUrl(req, `appliance_${appliance.id}.png`)
		},
		buttons: [
			{
				action: 'message',
				label: '켜기',
				messageText: `${appliance.name} 켜줘`
			},
			{
				action: 'message',
				label: '끄기',
				messageText: `${appliance.name} 꺼줘`
			}
		]
	}));

	return {
		version: '2.0',
		template: {
			outputs: [
				{
					carousel: {
						type: 'basicCard',
						items: carouselItems
					}
				}
			]
		}
	};
}

function parseIntent(body) {
	const utterance = (body && body.userRequest && body.userRequest.utterance) || '';
	console.log(`[parseIntent] utterance="${utterance}" (length=${utterance.length})`);

	// 가전 제어 intent 확인
	const isAppliance = /가전|제어|공기청정|청소기|에어컨|세탁|TV/.test(utterance);
	console.log(`[parseIntent] isAppliance=${isAppliance}`);
	if (isAppliance) {
		console.log(`[parseIntent] ✅ Matched appliance keywords`);
		return 'appliance';
	}

	// 재구매 intent 확인
	const isRebuy = /재구매|구매|장보기|주문|쿠팡|이마트|컬리|마켓컬리/.test(utterance);
	console.log(`[parseIntent] isRebuy=${isRebuy}`);
	if (isRebuy) {
		console.log(`[parseIntent] ✅ Matched rebuy keywords`);
		return 'rebuy';
	}

	// 냉장고 intent 확인 (재료/식품/보관 관련)
	const isFridge = /냉장고|재료|식재료|식품|유통기한|남았|보관|재고|먹을|반찬|채소|과일|고기|우유|계란|달걀/.test(utterance);
	console.log(`[parseIntent] isFridge=${isFridge}`);
	if (isFridge) {
		console.log(`[parseIntent] ✅ Matched fridge keywords`);
		return 'fridge';
	}

	console.log(`[parseIntent] → unknown (냉장고/가전 무관)`);
	return 'unknown';
}

// 자연어 발화에서 상품명 추출
function extractProductNames(utterance) {
	const koreanPattern = /[가-힣]{2,10}(?:용|가)?/g;
	const matches = utterance.match(koreanPattern) || [];

	const stopwords = new Set(['있니', '있어', '남았', '있을', '해', '가', '을', '이', '는', '을', '고', '나', '요', '에', '로', '에서', '냉장고', '있나', '있습니다', '했나', '했나요']);
	return matches.filter(m => !stopwords.has(m) && m.length > 1).slice(0, 3);
}

// 냉장고 재료 검색 (PoC 목업용)
function searchPantryItems(allItems, searchTerms) {
	if (!Array.isArray(searchTerms) || searchTerms.length === 0) return [];

	const results = [];
	const seen = new Set();

	for (const term of searchTerms) {
		const regex = new RegExp(term, 'i');
		for (const item of allItems) {
			const key = item.name;
			if (seen.has(key)) continue;

			if (regex.test(item.name)) {
				results.push(item);
				seen.add(key);
			}
		}
	}

	return results;
}

// 검색 결과를 카카오 응답으로 변환 (폴백용 - quickReplies 제외)
function buildSearchResponse(searchResults) {
	if (!searchResults || searchResults.length === 0) {
		return wrapFallback([
			{ simpleText: { text: '찾으시는 재료가 냉장고에 없습니다.' } },
		]);
	}

	const shown = searchResults.slice(0, MAX_LIST_ITEMS);
	const overflow = searchResults.length - shown.length;

	const STATUS_LABEL = { expired: '만료', approaching: '임박', fresh: '신선', unknown: '미설정' };

	const listItems = shown.map((item) => {
		// 상태 라벨
		const statusLabel = STATUS_LABEL[item.expiry_status] || '미설정';

		// 날짜 정보
		let dateInfo = '';
		if (item.days_until_expiry !== null && item.days_until_expiry !== undefined) {
			const d = item.days_until_expiry;
			if (d < 0) {
				dateInfo = `${Math.abs(d)}일 지남`;
			} else if (d === 0) {
				dateInfo = '오늘까지';
			} else {
				dateInfo = `${d}일 남음`;
			}
		}

		const description = dateInfo ? `${statusLabel} · ${dateInfo}` : statusLabel;

		return {
			title: item.name,
			description,
		};
	});

	const title = overflow > 0
		? `찾은 재료 (${shown.length}/${searchResults.length})`
		: `찾은 재료 (${shown.length}개)`;

	return wrapFallback([
		{
			listCard: {
				header: { title },
				items: listItems,
			},
		},
	]);
}

// 카카오 스킬 webhook (실제 백엔드와 동일 경로)
app.post('/api/kakao/webhook', (req, res) => {
	try {
		console.log('🔔 [WEBHOOK] 요청 받음!');
		console.log('[webhook] full request body=', JSON.stringify(req.body, null, 2));

		const utterance =
			(req.body && req.body.userRequest && req.body.userRequest.utterance) || '(none)';

		console.log(
			'[webhook] utterance=',
			JSON.stringify(utterance)
		);

		const intent = parseIntent(req.body);
		let response;
		if (intent === 'rebuy') {
			response = buildRebuyResponse(req);
		} else if (intent === 'appliance') {
			// 기기 켜기/끄기 처리
			const turnOnMatch = utterance.match(/(\S+)\s+(켜졌|켜줬|켜)/);
			const turnOffMatch = utterance.match(/(\S+)\s+(꺼졌|꺼줬|꺼)/);

			if (turnOnMatch) {
				const deviceName = turnOnMatch[1];
				const appliance = findAppliance(deviceName);
				if (appliance) {
					changeApplianceStatus(deviceName, 'on');
					response = wrap([{
						simpleText: { text: `켜졌습니다.` }
					}]);
				} else {
					response = buildApplianceResponse(req);
				}
			} else if (turnOffMatch) {
				const deviceName = turnOffMatch[1];
				const appliance = findAppliance(deviceName);
				if (appliance) {
					changeApplianceStatus(deviceName, 'off');
					response = wrap([{
						simpleText: { text: `꺼졌습니다.` }
					}]);
				} else {
					response = buildApplianceResponse(req);
				}
			} else {
				response = buildApplianceResponse(req);
			}
		} else if (intent === 'fridge') {
			response = buildFridgeResponse(req);
		} else {
			// 냉장고/가전과 무관한 발화 → test 블록
			response = wrapFallback([{ simpleText: { text: 'test 블록입니다' } }]);
		}

		console.log(
			'[webhook] intent=',
			intent,
			'-> outputs=',
			response.template.outputs.map((o) => Object.keys(o)[0]).join(',')
		);

		// 첫 번째 이미지 URL만 로그
		const firstImageUrl = response.template?.outputs?.[0]?.carousel?.items?.[0]?.items?.[0]?.imageUrl
			|| response.template?.outputs?.[0]?.listCard?.items?.[0]?.imageUrl
			|| 'N/A';
		console.log('✅ [webhook] RESPONSE 이미지 URL:', firstImageUrl);

		console.log('\n==================== 📤 최종 응답 ====================');
		console.log(JSON.stringify(response, null, 2));
		console.log('===================================================\n');

		res.json(response);
	} catch (err) {
		console.error('webhook error:', err);

		const errorResponse = wrap([
			{
				simpleText: {
					text: '일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.'
				}
			}
		]);

		// 에러 응답도 로그
		console.log('[webhook] error response=', JSON.stringify(errorResponse, null, 2));

		res.json(errorResponse);
	}
});

// 발화 의도 판단: 가전 제어 vs 냉장고 검색
function determineUtteranceIntent(utterance) {
	// 가전 제어 키워드
	const isAppliance = /가전|제어|켜|꺼|공기청정|청소기|에어컨|세탁|TV|세제|환풍|히터|냉방/.test(utterance);
	if (isAppliance) {
		console.log(`[intent] 가전 제어 감지`);
		return 'appliance';
	}

	// 냉장고 검색 키워드
	const isFridge = /냉장고|재료|식재료|식품|유통기한|남았|보관|재고|먹을|반찬|채소|과일|고기|우유|계란|달걀|있(?:어|나|니|을)/.test(utterance);
	if (isFridge) {
		console.log(`[intent] 냉장고 검색 감지`);
		return 'fridge';
	}

	console.log(`[intent] unknown (냉장고/가전 무관)`);
	return 'unknown';
}

// 가전 제어 응답 생성 (발화 기반) - quickReplies 제외
function buildApplianceControlResponse(utterance, req) {
	// 켜기 패턴
	const turnOnMatch = utterance.match(/(\S+)\s*(?:켜(?:져|줬|라|요)?|켜줄)/);
	if (turnOnMatch) {
		const deviceName = turnOnMatch[1];
		const appliance = findAppliance(deviceName);
		if (appliance) {
			changeApplianceStatus(deviceName, 'on');
			console.log(`[appliance] ${deviceName} 켜짐`);
			return wrapFallback([
				{ simpleText: { text: `${deviceName}을(를) 켰습니다 🔌` } }
			]);
		}
	}

	// 끄기 패턴
	const turnOffMatch = utterance.match(/(\S+)\s*(?:꺼(?:져|줬|라|요)?|꺼줄)/);
	if (turnOffMatch) {
		const deviceName = turnOffMatch[1];
		const appliance = findAppliance(deviceName);
		if (appliance) {
			changeApplianceStatus(deviceName, 'off');
			console.log(`[appliance] ${deviceName} 꺼짐`);
			return wrapFallback([
				{ simpleText: { text: `${deviceName}을(를) 껐습니다 🔌` } }
			]);
		}
	}

	// 기기 목록 표시
	console.log(`[appliance] 기기 목록 표시`);
	return buildApplianceResponse(req);
}

// 자연어 발화 기반 스마트홈 통합 엔드포인트
// 발화 내용에 따라 냉장고 검색 vs 가전 제어로 자동 분기
app.post('/api/kakao/search-utterance', (req, res) => {
	try {
		console.log('\n🔔 [search-utterance] 요청 받음');
		console.log('[search-utterance] body=', JSON.stringify(req.body, null, 2));

		const utterance = (req.body && req.body.userRequest && req.body.userRequest.utterance) || '';
		console.log(`[search-utterance] utterance="${utterance}"`);

		if (!utterance || !utterance.trim()) {
			console.log('[search-utterance] ⚠️ 발화 없음, 에러 응답');
			return res.json(wrapFallback([
				{ simpleText: { text: '발화 내용을 확인할 수 없습니다.' } }
			]));
		}

		// 1. 발화 의도 판단
		const intent = determineUtteranceIntent(utterance);
		console.log(`[search-utterance] intent=${intent}`);

		let response;

		if (intent === 'appliance') {
			// 가전 제어
			console.log(`[search-utterance] 가전 제어 응답 생성`);
			response = buildApplianceControlResponse(utterance, req);
		} else if (intent === 'unknown') {
			// 냉장고/가전 무관 발화 → test 블록
			console.log(`[search-utterance] test 블록 응답 생성`);
			response = wrapFallback([{ simpleText: { text: 'test 블록입니다' } }]);
		} else {
			// 냉장고 검색
			console.log(`[search-utterance] 냉장고 검색 응답 생성`);

			// 2. 발화에서 상품명 추출
			const productNames = extractProductNames(utterance);
			console.log(`[search-utterance] 추출된 상품명=${JSON.stringify(productNames)}`);

			// 3. 냉장고 전체 재료 조회 (PoC 목업)
			const allItems = [...EXPIRED_ITEMS, ...FRESH_ITEMS];
			console.log(`[search-utterance] 냉장고 총 ${allItems.length}개 재료`);

			// 4. 상품명으로 검색
			const results = searchPantryItems(allItems, productNames);
			console.log(`[search-utterance] ✅ 검색 결과: ${results.length}개 항목`);

			// 5. 결과를 카카오 포맷으로 변환
			response = buildSearchResponse(results);
		}

		console.log('[search-utterance] 응답 생성:', JSON.stringify(response, null, 2));

		return res.json(response);
	} catch (err) {
		console.error('❌ [search-utterance] 에러:', err);
		console.error('[search-utterance] 스택:', err.stack);
		return res.json(wrapFallback([
			{ simpleText: { text: '요청 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' } }
		]));
	}
});

// ── 크리스마스 영화 추천 (TV A2UI → 카카오 스킬 PoC) ──
const XMAS_MOVIES = [
	{ id: 'gospel', title: '크리스마스 가스펠', tag: '따뜻한 음악과 가족' },
	{ id: 'intern', title: '인턴', tag: '마음 따뜻한 인생 영화' },
	{ id: 'cinema', title: '시네마 천국', tag: '클래식 명작의 감동' },
	{ id: 'scrooge', title: '스크루지: 크리스마스 캐럴', tag: '기묘한 성탄절 판타지' },
];

const XMAS_CHIPS = [
	{ label: '"크리스마스 가스펠 상세 정보 보여줘"', messageText: '크리스마스 가스펠 상세 정보 보여줘' },
	{ label: '"나 홀로 집에 틀어줘"', messageText: '나 홀로 집에 틀어줘' },
	{ label: '"인기 영화 추천해 줘"', messageText: '인기 영화 추천해 줘' },
];

function buildChristmasResponse(req) {
	const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
	const host = req.get('x-forwarded-host') || req.get('host') || `localhost:${PORT}`;
	const base = `${proto}://${host}`;
	return {
		version: '2.0',
		template: {
			outputs: [
				{
					simpleText: {
						text:
							'🎄 크리스마스에 보기 좋은 따뜻한 영화를 추천해 드려요.\n\n' +
							'크리스마스 가스펠, 인턴, 시네마 천국, 스크루지: 크리스마스 캐럴을 추천해 드립니다.',
					},
				},
				{
					carousel: {
						type: 'basicCard',
						items: XMAS_MOVIES.map((m) => ({
							title: m.title,
							description: m.tag,
							thumbnail: { imageUrl: `${base}/poster_${m.id}.png` },
							buttons: [
								{
									action: 'webLink',
									label: '상세 정보',
									webLinkUrl: `https://search.naver.com/search.naver?query=${encodeURIComponent(m.title + ' 영화')}`,
								},
							],
						})),
					},
				},
				{ simpleText: { text: '이런 것도 물어보세요 👇' } },
			],
			quickReplies: XMAS_CHIPS.map((c) => ({ label: c.label, action: 'message', messageText: c.messageText })),
		},
	};
}

app.post('/api/kakao/christmas-movies', (req, res) => {
	try {
		const utterance = req.body && req.body.userRequest && req.body.userRequest.utterance;
		console.log(`[christmas-movies] from=${req.ip} host=${req.get('host')} utterance=${JSON.stringify(utterance)}`);
		console.log('[christmas-movies] request body:', JSON.stringify(req.body));
		const body = buildChristmasResponse(req);
		console.log('[christmas-movies] response body:', JSON.stringify(body, null, 2));
		res.json(body);
	} catch (err) {
		console.error('[christmas-movies] error:', err);
		res.json(wrapFallback([{ simpleText: { text: '일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' } }]));
	}
});

// ---------------------------------------------------------------------------
// 콜백 시험: 1차 응답(useCallback)을 먼저 주고, callbackUrl 로 같은 응답을 1회 보낸다.
// 목적: "콜백 응답에서도 outputs 3개 + quickReplies 가 되는지" 카카오에서 확인 (LG버디 MR2 REQ-02)
//   CALLBACK_DELAY : 콜백을 보내기까지 대기(초). 기본 3  (TV AI Agent 처리 시간 흉내)
//   OUTPUT_COUNT   : 콜백 응답의 말풍선 수. 기본 3. 4 이상이면 카카오가 거절하는지 확인용
//   WITH_QUICK     : 'false' 이면 콜백 응답에서 quickReplies 를 뺀다 (기본 true)
// ---------------------------------------------------------------------------
const CALLBACK_DELAY = Number(process.env.CALLBACK_DELAY || 3);

function buildCallbackResponse(req, outputCount, withQuick) {
	const full = buildChristmasResponse(req);
	const base = full.template.outputs;
	const outputs = [];
	for (let i = 0; i < outputCount; i++) {
		// 3개를 넘는 말풍선은 번호가 붙은 simpleText 로 채운다 (개수 제한만 보려는 용도)
		outputs.push(base[i] || { simpleText: { text: `추가 말풍선 ${i + 1}` } });
	}
	const template = { outputs };
	if (withQuick) template.quickReplies = full.template.quickReplies;
	return { version: '2.0', template };
}

// ---- 요소 하나씩 시험하는 모드 (재배포 없이 GET /api/christmas-callback/mode?set=t 로 변경) ----
//   t   : simpleText 1개만
//   i   : simpleImage 1개만
//   c   : carousel(basicCard) 1개만
//   q   : simpleText 1개 + quickReplies 1개
//   all : 말풍선 3개 + quickReplies (기존 동작)
// 서버가 재시작(슬립 후 깨어남)되면 CALLBACK_MODE 환경 변수 값(기본 t)으로 돌아간다.
const CALLBACK_MODES = ['t', 'i', 'c', 'q', 'all'];
let callbackMode = CALLBACK_MODES.includes(process.env.CALLBACK_MODE) ? process.env.CALLBACK_MODE : 't';

function buildByMode(req, mode) {
	const full = buildChristmasResponse(req);
	const base = `${req.get('x-forwarded-proto') || req.protocol || 'https'}://${req.get('x-forwarded-host') || req.get('host')}`;
	switch (mode) {
		case 't':
			return { version: '2.0', template: { outputs: [{ simpleText: { text: '콜백 시험 1: 텍스트 말풍선 1개입니다.' } }] } };
		case 'i':
			return { version: '2.0', template: { outputs: [{ simpleImage: { imageUrl: `${base}/poster_gospel.png`, altText: '크리스마스 가스펠 포스터' } }] } };
		case 'c':
			return { version: '2.0', template: { outputs: [full.template.outputs[1]] } };
		case 'q':
			return {
				version: '2.0',
				template: {
					outputs: [{ simpleText: { text: '콜백 시험 4: 텍스트 + 바로가기입니다.' } }],
					quickReplies: [{ label: '확인', action: 'message', messageText: '확인' }],
				},
			};
		default:
			return null;
	}
}

app.get('/api/christmas-callback/mode', (req, res) => {
	const want = req.query.set;
	if (want !== undefined) {
		if (!CALLBACK_MODES.includes(want)) return res.status(400).json({ ok: false, allowed: CALLBACK_MODES });
		callbackMode = want;
		console.log(`[christmas-callback] mode changed -> ${callbackMode}`);
	}
	res.json({ ok: true, mode: callbackMode, allowed: CALLBACK_MODES });
});

async function sendCallback(callbackUrl, body, tag, receivedAt) {
	await new Promise((r) => setTimeout(r, CALLBACK_DELAY * 1000));
	try {
		const resp = await fetch(callbackUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});
		const text = await resp.text();
		// 카카오가 거절하면 status/본문에 이유가 담긴다. 이 로그가 이번 시험의 핵심 증거
		console.log(`[${tag}] callback result: status=${resp.status} elapsedSinceRequest=${Date.now() - receivedAt}ms body=${text}`);
	} catch (err) {
		console.error(`[${tag}] callback failed:`, err);
	}
}

app.post('/api/kakao/christmas-callback', (req, res) => {
	const tag = 'christmas-callback';
	try {
		const ur = (req.body && req.body.userRequest) || {};
		const callbackUrl = ur.callbackUrl;
		const outputCount = Math.max(1, Number(process.env.OUTPUT_COUNT || 3));
		const withQuick = process.env.WITH_QUICK !== 'false';
		console.log(`[${tag}] utterance=${JSON.stringify(ur.utterance)} hasCallbackUrl=${!!callbackUrl} outputs=${outputCount} quick=${withQuick}`);

		// 블록에 Callback 이 꺼져 있으면 callbackUrl 이 오지 않는다 → 바로 응답
		if (!callbackUrl) {
			console.log(`[${tag}] no callbackUrl: Callback option is OFF on the block, replying immediately`);
			return res.json(buildCallbackResponse(req, outputCount, withQuick));
		}

		const receivedAt = Date.now();
		const body = callbackMode === 'all' ? buildCallbackResponse(req, outputCount, withQuick) : buildByMode(req, callbackMode);
		console.log(`[${tag}] mode=${callbackMode} callback body: ${JSON.stringify(body)}`);
		sendCallback(callbackUrl, body, tag, receivedAt); // 응답과 별개로 백그라운드 전송

		return res.json({
			version: '2.0',
			useCallback: true,
			data: { text: 'LG버디 AI비서로 전송된 요청을 처리하고 있습니다.\n결과가 나오면 바로 알려드릴게요.' },
		});
	} catch (err) {
		console.error(`[${tag}] error:`, err);
		res.json(wrapFallback([{ simpleText: { text: '일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' } }]));
	}
});

// ---------------------------------------------------------------------------
// 동시 콜백 시험: 요청이 BATCH_SIZE(기본 3)개 쌓이면 callbackUrl 을 "랜덤한 순서"로 호출한다.
//   - 각 요청은 즉시 useCallback 응답을 받고, callbackUrl 은 큐에 쌓인다.
//   - 큐가 가득 차면 순서를 섞어서 CALLBACK_GAP_MIN~MAX 초 간격으로 하나씩 콜백한다.
//   - 콜백 말풍선과 서버 로그 모두에 "요청 순서(#n) → 도착 순서(m/N)" 를 찍는다.
//   BATCH_SIZE       : 몇 개 쌓이면 보낼지. 기본 3
//   CALLBACK_GAP_MIN : 콜백 사이 최소 간격(초). 기본 1
//   CALLBACK_GAP_MAX : 콜백 사이 최대 간격(초). 기본 5
// 주의: 카카오 callbackUrl 은 유효시간이 5분이고(1회 사용) 1번째 요청부터 마지막 요청이 올 때까지 기다려야 하므로
//       요청들을 5분 안에 연달아 보내야 한다. 시간 지나 안 찬 큐는 POST /api/kakao/callback-batch/flush 로 비운다.
// ---------------------------------------------------------------------------
const BATCH_SIZE = Math.max(1, Number(process.env.BATCH_SIZE || 3));
const CALLBACK_GAP_MIN = Number(process.env.CALLBACK_GAP_MIN || 1);
const CALLBACK_GAP_MAX = Math.max(CALLBACK_GAP_MIN, Number(process.env.CALLBACK_GAP_MAX || 5));

let batchSeq = 0; // 서버 기동 후 누적 요청 번호
let batchRound = 0; // 몇 번째 묶음인지
let batchQueue = []; // { seq, round, utterance, callbackUrl, receivedAt }
const batchHistory = []; // 최근 묶음 결과 (조회용)

function shuffle(arr) {
	const a = arr.slice();
	for (let i = a.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[a[i], a[j]] = [a[j], a[i]];
	}
	return a;
}

const hhmmss = (t) => new Date(t).toLocaleTimeString('ko-KR', { hour12: false, timeZone: 'Asia/Seoul' });

async function flushBatch(items, reason) {
	const round = ++batchRound;
	const order = shuffle(items);
	const total = order.length;
	const summary = {
		round,
		reason,
		requestOrder: items.map((x) => x.seq),
		callbackOrder: order.map((x) => x.seq),
		results: [],
	};
	batchHistory.push(summary);
	if (batchHistory.length > 20) batchHistory.shift();
	console.log(`[callback-batch] round=${round} (${reason}) 요청순서=${summary.requestOrder.join(',')} → 콜백순서=${summary.callbackOrder.join(',')}`);

	for (let i = 0; i < order.length; i++) {
		const it = order[i];
		const gap = CALLBACK_GAP_MIN + Math.random() * (CALLBACK_GAP_MAX - CALLBACK_GAP_MIN);
		await new Promise((r) => setTimeout(r, gap * 1000));

		const arrival = i + 1;
		const sentAt = Date.now();
		const text =
			`[콜백 ${arrival}/${total}번째 도착]\n` +
			`요청 순서: #${it.seq} (묶음 ${round}-${items.indexOf(it) + 1})\n` +
			`도착 순서: ${arrival}번째\n` +
			`발화: "${it.utterance}"\n` +
			`요청 ${hhmmss(it.receivedAt)} → 응답 ${hhmmss(sentAt)}`;
		const body = { version: '2.0', template: { outputs: [{ simpleText: { text } }] } };

		let status = null;
		let respText = '';
		try {
			const resp = await fetch(it.callbackUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			});
			status = resp.status;
			respText = await resp.text();
		} catch (err) {
			status = 'ERR';
			respText = String(err && err.message ? err.message : err);
		}
		// 콜백 응답 시점에 url 순서를 찍는다
		console.log(
			`[callback-batch] round=${round} 도착순서=${arrival}/${total} 요청순서=#${it.seq} callbackUrl=${it.callbackUrl} ` +
				`status=${status} 요청후=${sentAt - it.receivedAt}ms body=${respText}`
		);
		summary.results.push({ arrival, seq: it.seq, utterance: it.utterance, sentAt: new Date(sentAt).toISOString(), status, body: respText });
	}
	console.log(`[callback-batch] round=${round} 완료`);
}

function tryFlush(reason) {
	if (batchQueue.length === 0) return 0;
	const items = batchQueue;
	batchQueue = [];
	flushBatch(items, reason).catch((err) => console.error('[callback-batch] flush error:', err));
	return items.length;
}

app.post('/api/kakao/callback-batch', (req, res) => {
	const tag = 'callback-batch';
	try {
		const ur = (req.body && req.body.userRequest) || {};
		const callbackUrl = ur.callbackUrl;
		const utterance = ur.utterance || '';

		// 블록에서 Callback 이 꺼져 있으면 callbackUrl 이 없다 → 묶을 수 없으니 바로 응답
		if (!callbackUrl) {
			console.log(`[${tag}] no callbackUrl: 블록의 Callback 옵션이 꺼져 있음`);
			return res.json({ version: '2.0', template: { outputs: [{ simpleText: { text: '콜백이 꺼져 있습니다. 블록에서 "콜백 설정"을 켜주세요.' } }] } });
		}

		const seq = ++batchSeq;
		batchQueue.push({ seq, utterance, callbackUrl, receivedAt: Date.now() });
		console.log(`[${tag}] 요청 #${seq} 수신 utterance=${JSON.stringify(utterance)} 대기 ${batchQueue.length}/${BATCH_SIZE} callbackUrl=${callbackUrl}`);

		res.json({
			version: '2.0',
			useCallback: true,
			data: { text: `요청 #${seq} 접수 (${batchQueue.length}/${BATCH_SIZE})\n${BATCH_SIZE}개가 모이면 랜덤 순서로 답변드려요.` },
		});

		if (batchQueue.length >= BATCH_SIZE) tryFlush('full');
	} catch (err) {
		console.error(`[${tag}] error:`, err);
		res.json(wrapFallback([{ simpleText: { text: '일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' } }]));
	}
});

// 큐 상태 + 최근 묶음 결과 조회
app.get('/api/kakao/callback-batch', (_req, res) => {
	res.json({
		ok: true,
		batchSize: BATCH_SIZE,
		waiting: batchQueue.map((x) => ({ seq: x.seq, utterance: x.utterance, waitedMs: Date.now() - x.receivedAt })),
		history: batchHistory,
	});
});

// 덜 찬 큐를 강제로 비운다 (쌓인 만큼만 랜덤 순서로 콜백)
app.post('/api/kakao/callback-batch/flush', (_req, res) => {
	const n = tryFlush('manual');
	res.json({ ok: true, flushed: n });
});

// ---------------------------------------------------------------------------
// quickReplies 시험 (LG버디 MR2 기획 페이지 2-2 예제 확인용)
//   POST /api/kakao/qr-test   : 발화 "QR1"=발화형, "QR2"=블록 호출형(extra), "QR3"=되묻기. 그 외 발화는 안내 + QR1~3 바로가기
//   POST /api/kakao/qr-result : 블록 호출형 바로가기가 호출하는 스킬. action.clientExtra 를 그대로 보여준다.
//   QR_BLOCK_ID : 오픈빌더에서 만든 "QR 결과" 블록의 blockId (블록 호출형에 필요)
//   로컬 확인: curl -X POST localhost:4000/api/kakao/qr-test -H 'Content-Type: application/json' -d '{"userRequest":{"utterance":"QR3"}}'
// ---------------------------------------------------------------------------
const QR_BLOCK_ID = process.env.QR_BLOCK_ID || 'BLOCK_ID';

function qrResponse(text, quickReplies) {
	return { version: '2.0', template: { outputs: [{ simpleText: { text } }], quickReplies } };
}

function qrTimeChips(items) {
	return items.map(([label, time]) => ({
		action: 'block',
		label,
		messageText: label,
		blockId: QR_BLOCK_ID,
		extra: { prevUtterance: '조명 켜줘', time },
	}));
}

app.post('/api/kakao/qr-test', (req, res) => {
	try {
		const utterance = String((req.body && req.body.userRequest && req.body.userRequest.utterance) || req.query.type || '').trim().toUpperCase();
		console.log(`[qr-test] utterance=${JSON.stringify(utterance)} blockId=${QR_BLOCK_ID}`);
		if (QR_BLOCK_ID === 'BLOCK_ID') console.warn('[qr-test] QR_BLOCK_ID 가 설정되지 않았다. 블록 호출형(QR2, QR3)은 오픈빌더에서 거절된다.');
		let body;
		if (utterance === 'QR1' || utterance === '1') {
			body = qrResponse('처리했어요. 이어서 도와드릴까요?', [
				{ action: 'message', label: '다시 해줘', messageText: '다시 해줘' },
				{ action: 'message', label: 'TV에서 보기', messageText: 'TV에서 보기' },
			]);
		} else if (utterance === 'QR2' || utterance === '2') {
			body = qrResponse('처리했어요. 이어서 도와드릴까요?', qrTimeChips([['오후 8시', '20:00']]));
		} else if (utterance === 'QR3' || utterance === '3') {
			body = qrResponse('몇 시에 켜드릴까요?', qrTimeChips([['오후 6시', '18:00'], ['오후 8시', '20:00'], ['오후 10시', '22:00']]));
		} else {
			body = qrResponse('quickReplies 시험입니다. 아래에서 선택해 주세요.', [
				{ action: 'message', label: 'QR1 발화형', messageText: 'QR1' },
				{ action: 'message', label: 'QR2 블록호출형', messageText: 'QR2' },
				{ action: 'message', label: 'QR3 되묻기', messageText: 'QR3' },
			]);
		}
		console.log('[qr-test] response body:', JSON.stringify(body));
		res.json(body);
	} catch (err) {
		console.error('[qr-test] error:', err);
		res.json(wrapFallback([{ simpleText: { text: '일시적인 오류가 발생했습니다.' } }]));
	}
});

app.post('/api/kakao/qr-result', (req, res) => {
	try {
		const action = (req.body && req.body.action) || {};
		const utterance = req.body && req.body.userRequest && req.body.userRequest.utterance;
		const extra = action.clientExtra || {};
		console.log('[qr-result] utterance=%j clientExtra=%j', utterance, extra);
		console.log('[qr-result] request body:', JSON.stringify(req.body));
		const hasExtra = action.clientExtra && Object.keys(action.clientExtra).length > 0;
		const head = hasExtra
			? `이전 요청: ${extra.prevUtterance || '(없음)'}\n선택: ${utterance}\n시간: ${extra.time || '(없음)'}\n(extra 를 clientExtra 로 받았어요)`
			: `clientExtra 가 ${action.clientExtra ? '비어 있어요' : '오지 않았어요'}. 선택: ${JSON.stringify(utterance)}`;
		// 원인 파악용: 받은 action / userRequest 요약을 응답에 그대로 보여 준다 (simpleText 1000자 제한)
		const raw = JSON.stringify({ utterance, action, params: req.body && req.body.userRequest && req.body.userRequest.params });
		const text = `${head}\n\n[받은 요청]\n${raw}`.slice(0, 990);
		res.json({ version: '2.0', template: { outputs: [{ simpleText: { text } }] } });
	} catch (err) {
		console.error('[qr-result] error:', err);
		res.json(wrapFallback([{ simpleText: { text: '일시적인 오류가 발생했습니다.' } }]));
	}
});

// 헬스 체크 (Render/카카오 확인용)
app.get('/api/health', (_req, res) => {
	res.json({ success: true, data: { status: 'ok', poc: true, timestamp: new Date().toISOString() } });
});


// 루트 안내 (브라우저로 열었을 때)
app.get('/', (_req, res) => {
	res.type('text/plain').send('MealSnap x Kakao PoC server. POST /api/kakao/webhook or /api/kakao/search-utterance');
});

app.listen(PORT, '0.0.0.0', () => {
	console.log(`Kakao PoC server running on http://0.0.0.0:${PORT}`);
});
