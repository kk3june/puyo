import type { Metadata } from 'next';
import Room from '@/components/Room';
export const metadata: Metadata = { title: '멀티플레이 — PUYO ROOM', description: '최대 6명이 개인전이나 팀전으로 연쇄를 주고받는 멀티플레이 방.' };
export default function RoomPage() { return <Room />; }
